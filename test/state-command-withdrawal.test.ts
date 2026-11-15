import { Database } from "bun:sqlite";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWebhookRetry } from "../src/cli/webhook-retry.ts";
import { deliverCommand } from "../src/feedback/command-delivery.ts";
import { processPrCommand } from "../src/feedback/command-executor.ts";
import { StateDb } from "../src/state/db.ts";
import {
  CONFIGURATION_WITHDRAWAL_TABLE,
  isLiveWork,
  liveWorkSql,
  webhookClaimFence,
  withdrawReceipt,
} from "../src/webhook/lifecycle.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

const fixtures: Awaited<ReturnType<typeof serviceFixture>>[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.state.close();
  setSystemTime();
});
async function fixture() {
  const f = await serviceFixture();
  fixtures.push(f);
  setSystemTime(f.clock.now());
  const claim = (id: string) =>
    f.state.claimPrCommand({
      ...f.key,
      comment_id: id,
      command: "review",
      actor: "owner",
      target_head: f.pr.head_sha,
      body_digest: "c".repeat(64),
      created_at: f.at,
      claim_token: id,
    });
  const withdraw = () =>
    f.state.retireUnconfiguredWebhookRepositories({ owner: "worker", configuredRepos: [], now: f.at });
  const restore = () =>
    f.state.retireUnconfiguredWebhookRepositories({
      owner: "worker",
      configuredRepos: [f.pr.repo],
      now: f.at,
    });
  const opts = {
    post: true,
    ref: f.pr,
    state: f.state,
    vcs: f.provider,
    expectedBotLogin: "revu[bot]",
    now: f.clock.now,
  };
  return { ...f, claim, withdraw, restore, opts };
}

for (const dispatched of [false, true]) {
  for (const other of [
    "claimed",
    "completed",
    "refused",
    "failed",
    "queued",
    "deferred",
    "running",
  ] as const) {
    test(`withdrawn dispatched=${dispatched} cannot win against ${other}`, async () => {
      const f = await fixture();
      expect(f.claim("100")).toBe(true);
      if (dispatched)
        expect(
          f.state.markPrCommandDispatched({
            ...f.key,
            comment_id: "100",
            claim_token: "100",
            now: f.at,
            prepared_head: f.pr.head_sha,
          }),
        ).toBe(true);
      f.withdraw();
      expect(f.state.getPrCommand({ ...f.key, comment_id: "100" })).toMatchObject({
        status: "failed",
        claim_token: null,
        stuck_at: f.at,
      });
      f.restore();
      const live = ["claimed", "queued", "deferred", "running"].includes(other);
      if (other === "queued" || other === "deferred" || other === "running") {
        const raw = (f.state as unknown as { db: import("bun:sqlite").Database }).db;
        f.enqueue();
        raw.run(
          "UPDATE webhook_deliveries SET status = ?, acknowledged_at = ?, retry_phase = 'execution' WHERE delivery_id = 'd'",
          [other, f.at],
        );
      } else {
        expect(f.claim(f.key.comment_id)).toBe(true);
        if (other !== "claimed")
          expect(
            f.state.finishPrCommand({
              ...f.key,
              claim_token: f.key.comment_id,
              status: other,
              reply: "Finished",
            }),
          ).toBe(true);
      }
      expect(f.state.firstWebhookSpend(f.key)?.comment_id ?? null).toBe(live ? f.key.comment_id : null);
      expect(f.state.commandSpendBlocker(f.key)).toBeNull();
    });
  }
}

for (const dispatched of [false, true]) {
  test(`withdrawal preserves committed=${dispatched} receipt blockers and admits fresh comments end to end`, async () => {
    const f = await fixture();
    expect(f.claim("100")).toBe(true);
    expect(f.claim("110")).toBe(true);
    expect(f.state.getPrCommand({ ...f.key, comment_id: "110" })?.spend_blocked_by).toBe("100");
    if (dispatched)
      expect(
        f.state.markPrCommandDispatched({
          ...f.key,
          comment_id: "100",
          claim_token: "100",
          now: f.at,
          prepared_head: f.pr.head_sha,
        }),
      ).toBe(true);
    f.withdraw();
    f.restore();
    expect(f.state.getPrCommand({ ...f.key, comment_id: "100" })?.dispatched_at).toBe(
      dispatched ? f.at : null,
    );
    expect(f.state.getPrCommand({ ...f.key, comment_id: "110" })?.spend_blocked_by).toBe(
      dispatched ? "100" : null,
    );
    expect(f.state.getPrCommand({ ...f.key, comment_id: "110" })?.status).toBe(
      dispatched ? "refused" : "failed",
    );
    expect(f.state.commandSpendBlocker({ ...f.key, comment_id: "110" })).toBe(dispatched ? "100" : null);
    expect(f.state.listClaimedPrCommands(f.pr.repo, f.pr.number, "2099-01-01T00:00:00.000Z")).toEqual([]);
    expect(f.state.listCommandMaintenancePrs({ at: f.at, staleBefore: "2099-01-01T00:00:00.000Z" })).toEqual(
      [],
    );
    let reviews = 0;
    await processPrCommand(
      {
        ...f.opts,
        acquireReviewLease: () => true,
        review: async () => {
          reviews++;
          await f.runner.run({ agent: "reviewer", prompt: "offline", cwd: "." });
          return {};
        },
      },
      f.comment,
    );
    expect(reviews).toBe(1);
    expect(f.effects).toContain("run");
    expect(f.state.getPrCommand(f.key)?.status).toBe("completed");
  });
}

for (const dispatched of [false, true]) {
  test(`withdrawn webhook winner preserves committed=${dispatched} losers without blocking fresh work`, async () => {
    const f = await fixture();
    const raw = (f.state as unknown as { db: Database }).db;
    f.enqueue();
    raw.run("UPDATE webhook_deliveries SET status='queued', acknowledged_at=?, retry_phase='execution'", [
      f.at,
    ]);
    const delivery = f.state.claimWebhookDelivery({
      delivery_id: "d",
      owner: "worker",
      lane: "execution",
      now: f.at,
    });
    expect(delivery).not.toBeNull();
    expect(
      f.state.claimWebhookPrCommand({
        ...f.key,
        ...webhookClaimFence(delivery),
        delivery_id: "d",
        owner: "worker",
        command: "review",
        actor: "owner",
        target_head: f.pr.head_sha,
        body_digest: "c".repeat(64),
        created_at: f.at,
        claim_token: "bound",
      }),
    ).toBe(true);
    expect(f.claim("124")).toBe(true);
    if (dispatched)
      expect(
        f.state.markWebhookDispatched({
          ...webhookClaimFence(delivery),
          delivery_id: "d",
          owner: "worker",
          now: f.at,
          prepared_head: f.pr.head_sha,
        }),
      ).toBe(true);
    f.withdraw();
    f.restore();
    expect(f.state.hasRunningWebhook(f.key)).toBe(false);
    expect(f.state.getPrCommand(f.key)?.status).toBe("failed");
    expect(f.state.getPrCommand({ ...f.key, comment_id: "124" })?.status).toBe(
      dispatched ? "refused" : "failed",
    );
    expect(f.state.commandSpendBlocker({ ...f.key, comment_id: "124" })).toBe(
      dispatched ? f.key.comment_id : null,
    );
    expect(f.claim("125")).toBe(true);
    expect(f.state.commandSpendBlocker({ ...f.key, comment_id: "125" })).toBeNull();
  });
}

for (const status of Object.keys(
  CONFIGURATION_WITHDRAWAL_TABLE,
) as (keyof typeof CONFIGURATION_WITHDRAWAL_TABLE)[]) {
  test(`withdrawal table terminalizes ${status} and retains outcomes`, () => {
    expect(withdrawReceipt(status)).toEqual({
      status: status === "claimed" || status === "pending" ? "failed" : status,
      retirement_reason: "unconfigured",
    });
    expect(withdrawReceipt(status, "100").status).toBe(
      status === "claimed" || status === "pending" ? "refused" : status,
    );
  });
}

for (const status of ["pending", "claimed", "completed", "refused", "failed"] as const) {
  for (const withdrawn of [false, true]) {
    test(`live receipt predicate and SQL agree: ${status}, withdrawn=${withdrawn}`, async () => {
      const f = await fixture();
      expect(f.claim(f.key.comment_id)).toBe(true);
      const raw = (f.state as unknown as { db: import("bun:sqlite").Database }).db;
      raw.run("UPDATE pr_commands SET status = ?, retirement_reason = ?", [
        status,
        withdrawn ? "unconfigured" : null,
      ]);
      const c = f.state.getPrCommand(f.key);
      const expected = status === "claimed" && !withdrawn;
      expect(isLiveWork("receipt", c)).toBe(expected);
      expect(raw.query(`SELECT 1 FROM pr_commands WHERE ${liveWorkSql("receipt")}`).get() !== null).toBe(
        expected,
      );
    });
  }
}

for (const dispatched of [false, true]) {
  test(`reopen repairs legacy withdrawn claimed receipt, dispatched=${dispatched}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-withdrawn-"));
    const path = join(dir, "state.db");
    let state = await StateDb.open(path);
    try {
      const key = { repo: "o/r", pr: 1, comment_id: "100" };
      expect(
        state.claimPrCommand({
          ...key,
          command: "review",
          actor: "owner",
          target_head: "a".repeat(40),
          body_digest: "c".repeat(64),
          created_at: new Date().toISOString(),
          claim_token: "old",
        }),
      ).toBe(true);
      state.close();
      const raw = new Database(path);
      raw.run(
        "UPDATE pr_commands SET claim_token = NULL, stuck_at = updated_at, dispatched_at = ?, delivery_error = 'Repository unconfigured; restore policy and explicitly retry delivery. No new posts are authorized.'",
        [dispatched ? new Date().toISOString() : null],
      );
      raw.close();
      state = await StateDb.open(path);
      expect(state.getPrCommand(key)).toMatchObject({
        status: "failed",
        retirement_reason: "unconfigured",
        claim_token: null,
      });
      expect(state.firstWebhookSpend(key)).toBeNull();
      expect(state.retryPrCommandDelivery(key)).toBe(true);
    } finally {
      state.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("withdrawn terminal receipt can be retried, but its reply is permanently dropped", async () => {
  const f = await fixture();
  expect(f.claim(f.key.comment_id)).toBe(true);
  expect(
    f.state.finishPrCommand({
      ...f.key,
      claim_token: f.key.comment_id,
      status: "completed",
      reply: "Preserved but never posted",
      at: f.at,
    }),
  ).toBe(true);
  f.withdraw();
  expect(f.state.getPrCommand(f.key)).toMatchObject({
    status: "completed",
    retirement_reason: "unconfigured",
    reply: "Preserved but never posted",
  });
  expect(await runWebhookRetry(f.pr.repo, "1", f.key.comment_id, { state: f.state, stdout: () => {} })).toBe(
    0,
  );
  await deliverCommand(f.opts, f.key.comment_id);
  expect(f.effects).toEqual([]);
  f.restore();
  await deliverCommand(f.opts, f.key.comment_id);
  expect(f.effects).toEqual([]);
});
