import { afterEach, expect, setSystemTime, test } from "bun:test";
import { buildCommandHost } from "../src/cli/command-host.ts";
import { processPrCommand } from "../src/feedback/command-executor.ts";
import { acknowledgeWebhook } from "../src/webhook/acknowledgement.ts";
import { executeWebhook } from "../src/webhook/execution.ts";
import { committedSpendBlocker, spendWinner, webhookClaimFence } from "../src/webhook/lifecycle.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

const resources: Awaited<ReturnType<typeof serviceFixture>>[] = [];
afterEach(() => {
  for (const f of resources.splice(0)) f.state.close();
  setSystemTime();
});

async function fixture(command: "review" | "ultrareview" = "review") {
  const f = await serviceFixture();
  resources.push(f);
  setSystemTime(f.clock.now());
  const winner = {
    ...f.key,
    command: "review",
    actor: "owner",
    target_head: f.pr.head_sha,
    body_digest: "c".repeat(64),
    created_at: f.at,
    claim_token: "winner",
  };
  expect(f.state.claimPrCommand(winner)).toBe(true);
  f.comment.id = "124";
  f.comment.body = `@revu ${command}`;
  f.state.admitWebhookDelivery(
    {
      ...winner,
      comment_id: "124",
      command,
      delivery_id: "second",
      event: "issue_comment",
      received_at: f.at,
    },
    { status: "pending_ack" },
  );
  const delivery = f.state.claimWebhookDelivery({
    delivery_id: "second",
    lane: "ack",
    owner: "worker",
    now: f.at,
  });
  if (!delivery) throw new Error("missing acknowledgement claim");
  const authorize = () => {
    expect(
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(delivery),
        delivery_id: "second",
        owner: "worker",
        status: "queued",
        now: f.at,
      }),
    ).toBe(true);
  };
  const dispatch = () =>
    expect(f.state.markPrCommandDispatched({ prepared_head: "a".repeat(40), ...winner, now: f.at })).toBe(
      true,
    );
  const finish = () =>
    expect(f.state.finishPrCommand({ ...winner, status: "completed", reply: "Reviewed" })).toBe(true);
  return { ...f, winner, delivery, authorize, dispatch, finish };
}

test.each([
  { committed: 0, winner: "124", blocker: null },
  { committed: 1, winner: undefined, blocker: "123" },
])("lifecycle election after winner finishes: %j", ({ committed, winner, blocker }) => {
  const candidate = {
    comment_id: "124",
    created_at: "2026-10-01T00:00:00.000Z",
    running: 0,
    dispatched: 0,
    spend_blocked_by: "123",
    committed,
  };
  expect(committedSpendBlocker(candidate)).toBe(blocker);
  expect(spendWinner([candidate])?.comment_id).toBe(winner);
});

// The acknowledgement boundary must not change dispatch's durable election.
for (const command of ["review", "ultrareview"] as const)
  for (const ack of ["pending", "complete"] as const)
    for (const winner of ["claimed", "dispatched", "finished"] as const)
      test(`${command}: ack ${ack}, winner ${winner} preserves only dispatched spend`, async () => {
        const f = await fixture(command);
        expect(f.state.getWebhookDelivery("second")?.spend_blocked_by).toBe("123");
        if (ack === "complete") f.authorize();
        if (winner !== "claimed") f.dispatch();
        if (winner === "finished") f.finish();
        const second = { ...f.key, comment_id: "124" };
        expect(f.state.commandSpendBlocker(second)).toBe("123");
        if (ack === "pending") f.authorize();
        // A claimed-only winner's terminal refusal releases its provisional election.
        if (winner !== "finished") f.finish();
        const expected = winner === "claimed" ? null : "123";
        expect(f.state.commandSpendBlocker(second)).toBe(expected);
        expect(f.state.commandSpendBlocker(second)).toBe(expected);
        // The same rule survives the execution claim and its bound receipt CAS.
        const execution = f.state.claimWebhookDelivery({
          delivery_id: "second",
          lane: "execution",
          owner: "worker",
          now: f.at,
        });
        if (!execution) throw new Error("missing execution claim");
        expect(f.state.commandSpendBlocker(second)).toBe(expected);
        expect(
          f.state.claimWebhookPrCommand({
            ...f.winner,
            ...webhookClaimFence(execution),
            ...second,
            command,
            delivery_id: "second",
            owner: "worker",
            claim_token: "second",
          }),
        ).toBe(true);
        expect(f.state.commandSpendBlocker(second)).toBe(expected);
        if (expected === null) {
          expect(
            f.state.markWebhookDispatched({
              prepared_head: "a".repeat(40),
              ...webhookClaimFence(execution),
              delivery_id: "second",
              owner: "worker",
              now: f.at,
            }),
          ).toBe(true);
        } else expect(f.state.getPrCommand(second)?.dispatched_at).toBeNull();
      });

for (const winner of ["claimed", "dispatched", "finished"] as const)
  test(`poll receipt provisional blocker with winner ${winner}`, async () => {
    const f = await fixture();
    const second = { ...f.winner, comment_id: "125", claim_token: "second" };
    expect(f.state.claimPrCommand(second)).toBe(true);
    expect(f.state.getPrCommand(second)?.spend_blocked_by).toBe("123");
    if (winner !== "claimed") f.dispatch();
    if (winner === "finished") f.finish();
    expect(f.state.commandSpendBlocker(second)).toBe("123");
    if (winner !== "finished") f.finish();
    expect(f.state.commandSpendBlocker(second)).toBe(winner === "claimed" ? null : "123");
  });

for (const command of ["review", "ultrareview"] as const)
  test(`${command}: acknowledgement retry cannot replace a committed blocker with an undispatched winner`, async () => {
    const f = await fixture(command);
    f.dispatch();
    expect(
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(f.delivery),
        delivery_id: "second",
        owner: "worker",
        status: "deferred",
        phase: "authorization",
        now: f.at,
      }),
    ).toBe(true);
    f.finish();
    const provisional = { ...f.winner, comment_id: "125", claim_token: "preparing" };
    expect(f.state.claimPrCommand(provisional)).toBe(true);
    await f.clock.advance(30_000);
    const at = new Date(f.clock.now()).toISOString();
    const delivery = f.state.claimWebhookDelivery({
      delivery_id: "second",
      lane: "ack",
      owner: "worker",
      now: at,
    });
    if (!delivery) throw new Error("missing acknowledgement retry");
    expect(delivery.spend_blocked_by).toBe("123");
    expect(f.state.finishPrCommand({ ...provisional, status: "refused", reply: "Budget exhausted" })).toBe(
      true,
    );
    expect(f.state.getPrCommand(provisional)?.dispatched_at).toBeNull();
    const context = { owner: "worker", signal: new AbortController().signal, owns: () => true };
    await acknowledgeWebhook(
      {
        state: f.state,
        vcs: f.provider,
        maxCommandAgeHours: 24,
        expectedBotLogin: "revu[bot]",
        now: f.clock.now,
      },
      delivery,
      context,
    );
    const second = { ...f.key, comment_id: "124" };
    expect(f.state.commandSpendBlocker(second)).toBe("123");
    const execution = f.state.claimWebhookDelivery({
      delivery_id: "second",
      lane: "execution",
      owner: "worker",
      now: at,
    });
    if (!execution) throw new Error("missing execution claim");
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
          deps: { runner: f.runner, now: () => at },
        },
      },
      execution,
      context,
    );
    expect(f.state.getPrCommand(second)).toMatchObject({
      status: "refused",
      spend_blocked_by: "123",
      dispatched_at: null,
    });
    expect(f.state.getPrCommand(second)?.reply).toContain("#123");
    expect(f.state.getWebhookDelivery("second")?.status).toBe("done");
    expect(f.effects).not.toContain("run");
  });

test("acknowledgement overlaps poll dispatch, then refuses after winner completes without paid replay", async () => {
  const f = await serviceFixture();
  resources.push(f);
  setSystemTime(f.clock.now());
  const repo = f.config.repos[0];
  if (!repo) throw new Error("missing repo");
  const context = { owner: "worker", signal: new AbortController().signal, owns: () => true };
  const hostInput = {
    config: f.config,
    repo,
    repoPath: ".",
    pr: f.pr,
    provider: f.provider,
    state: f.state,
    expectedBotLogin: "revu[bot]",
    deps: {
      runner: f.runner,
      now: () => f.at,
      review: async (input: Parameters<NonNullable<import("../src/cli/poll.ts").PollDeps["review"]>>[0]) => {
        if (!input.wrapRunner) throw new Error("missing runner wrapper");
        await input.wrapRunner(f.runner, "a".repeat(40)).run({ agent: "reviewer", prompt: "", cwd: "." });
        return { exitCode: 0, posted: true, findings: 0, inline: 0, overflow: 0 };
      },
    },
  };
  const winnerComment = { ...f.comment };
  let acknowledgement: Promise<void> | undefined;
  let resume!: () => void;
  let listing!: () => void;
  const entered = new Promise<void>((resolve) => {
    listing = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const list = f.provider.listIssueCommentReactions;
  f.provider.listIssueCommentReactions = async (...args) => {
    if (args[1] === "124" && args[2].content === "eyes") {
      listing();
      await gate;
    }
    return list?.(...args) ?? [];
  };
  const review = hostInput.deps.review;
  hostInput.deps.review = async (input) => {
    f.comment.id = "124";
    f.enqueue("second");
    const delivery = f.state.claimWebhookDelivery({
      delivery_id: "second",
      lane: "ack",
      owner: "worker",
      now: f.at,
    });
    if (!delivery) throw new Error("missing acknowledgement");
    acknowledgement = acknowledgeWebhook(
      {
        state: f.state,
        vcs: f.provider,
        maxCommandAgeHours: 24,
        expectedBotLogin: "revu[bot]",
        now: f.clock.now,
      },
      delivery,
      context,
    );
    // Pause the real acknowledgement inside its eyes listing, before the queued CAS.
    await entered;
    expect(f.state.getWebhookDelivery("second")).toMatchObject({
      status: "running",
      acknowledged_at: null,
      spend_blocked_by: "123",
    });
    const result = await review(input);
    expect(f.state.getWebhookDelivery("second")?.acknowledged_at).toBeNull();
    return result;
  };
  // Build after installing the interleaving dependency.
  const winnerHost = buildCommandHost(hostInput);
  try {
    await processPrCommand(winnerHost.opts, winnerComment);
    expect(f.state.getPrCommand(f.key)?.status).toBe("completed");
    expect(f.effects.filter((effect) => effect === "run")).toHaveLength(1);
    winnerHost.release();
    resume();
    await acknowledgement;
    expect(f.state.getWebhookDelivery("second")?.status).toBe("queued");
    const delivery = f.state.claimWebhookDelivery({
      delivery_id: "second",
      lane: "execution",
      owner: "worker",
      now: f.at,
    });
    if (!delivery) throw new Error("missing execution claim");
    await executeWebhook(
      {
        mode: "execute",
        state: f.state,
        host: { ...hostInput, deps: { ...hostInput.deps, review } },
        now: f.clock.now,
      },
      delivery,
      context,
    );
    expect(f.state.getPrCommand({ ...f.key, comment_id: "124" })).toMatchObject({
      status: "refused",
      spend_blocked_by: "123",
      dispatched_at: null,
    });
    expect(f.state.getPrCommand({ ...f.key, comment_id: "124" })?.reply).toContain("#123");
    expect(f.state.getWebhookDelivery("second")?.status).toBe("done");
    expect(f.effects.filter((effect) => effect === "run")).toHaveLength(1);
  } finally {
    resume();
    await acknowledgement;
    winnerHost.release();
  }
});
