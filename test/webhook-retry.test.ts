import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWebhookRetry } from "../src/cli/webhook-retry.ts";
import { addCommandEyes } from "../src/feedback/command-reactions.ts";
import { StateDb } from "../src/state/db.ts";
import { controlledWork } from "./helpers/webhook-worker/clock.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

const key = { repo: "o/r", pr: 7, comment_id: "42" };
const at = Date.parse("2026-10-29T12:00:00.000Z");
const staleBefore = new Date(at - 10 * 60_000).toISOString();
beforeEach(() => setSystemTime(at));
afterEach(() => setSystemTime());

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "revu-webhook-retry-"));
  const path = join(dir, "state.db");
  const state = await StateDb.open(path);
  const raw = new Database(path);
  state.claimPrCommand({
    ...key,
    command: "review",
    actor: "member",
    target_head: "a".repeat(40),
    body_digest: "b".repeat(64),
    created_at: new Date(at).toISOString(),
    claim_token: "claim",
  });
  state.finishPrCommand({ ...key, claim_token: "claim", status: "completed", reply: "Reviewed" });
  state.recordPrCommandReplyAttempt(key);
  state.recordPrCommandDeliveryError({ ...key, error: "permission denied", stuck: true });
  state.acquirePrCommandDelivery({ ...key, owner: "dead", staleBefore });
  return {
    state,
    raw,
    async cleanup() {
      raw.close();
      state.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

for (const claimedAt of ["2026-10-29T11:49:59Z", null]) {
  for (const viaCli of [false, true]) {
    test(`retry reclaims ${claimedAt === null ? "undated" : "expired"} delivery ownership via ${viaCli ? "CLI" : "state"}`, async () => {
      const clock = spyOn(Date, "now").mockReturnValue(at);
      const f = await fixture();
      const lines: string[] = [];
      try {
        f.raw.run("UPDATE pr_commands SET delivery_claimed_at = ?", [claimedAt]);
        expect(f.state.listCommandMaintenancePrs({ at: new Date(at).toISOString(), staleBefore })).toEqual(
          [],
        );
        if (viaCli) {
          expect(
            await runWebhookRetry("o/r", "7", "42", { state: f.state, stdout: (line) => lines.push(line) }),
          ).toBe(0);
          expect(lines).toEqual(["Receipt delivery re-armed; command will not rerun."]);
        } else {
          expect(f.state.retryPrCommandDelivery(key)).toBe(true);
        }
        expect(f.state.getPrCommand(key)).toMatchObject({
          status: "completed",
          reply: "Reviewed",
          delivery_owner: null,
          delivery_claimed_at: null,
          delivery_attempts: 0,
          delivery_error: null,
          stuck_at: null,
          next_delivery_at: null,
        });
        expect(f.state.listCommandMaintenancePrs({ at: new Date(at).toISOString(), staleBefore })).toEqual([
          { repo: "o/r", pr: 7 },
        ]);
        expect(f.state.renewPrCommandDelivery({ ...key, owner: "dead" })).toBe(false);
        expect(f.state.acquirePrCommandDelivery({ ...key, owner: "new", staleBefore })).toBe(true);
      } finally {
        clock.mockRestore();
        await f.cleanup();
      }
    });
  }
}

for (const claimedAt of [staleBefore, "2026-10-29T11:50:00Z", "2026-10-29T12:00:00.000Z"]) {
  test(`retry preserves live delivery ownership at ${claimedAt}`, async () => {
    const clock = spyOn(Date, "now").mockReturnValue(at);
    const f = await fixture();
    const lines: string[] = [];
    try {
      f.raw.run("UPDATE pr_commands SET delivery_claimed_at = ?", [claimedAt]);
      const before = f.state.getPrCommand(key);
      expect(f.state.retryPrCommandDelivery(key)).toBe(false);
      expect(
        await runWebhookRetry("o/r", "7", "42", { state: f.state, stdout: (line) => lines.push(line) }),
      ).toBe(1);
      expect(lines).toEqual(["receipt is in progress"]);
      expect(f.state.getPrCommand(key)).toEqual(before);
    } finally {
      clock.mockRestore();
      await f.cleanup();
    }
  });
}

test("retry preserves an expired delivery lease while its webhook is running", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(at);
  const f = await fixture();
  const lines: string[] = [];
  try {
    f.raw.run("UPDATE pr_commands SET delivery_claimed_at = ?", ["2026-10-29T11:49:59.000Z"]);
    f.state.admitWebhookDelivery(
      {
        delivery_id: "running",
        ...key,
        event: "issue_comment",
        actor: "member",
        command: "review",
        body_digest: "b".repeat(64),
        created_at: new Date(at).toISOString(),
        received_at: new Date(at).toISOString(),
      },
      { status: "pending_ack" },
    );
    f.raw.run("UPDATE webhook_deliveries SET status = 'running'");
    const before = f.state.getPrCommand(key);
    expect(f.state.retryPrCommandDelivery(key)).toBe(false);
    expect(
      await runWebhookRetry("o/r", "7", "42", { state: f.state, stdout: (line) => lines.push(line) }),
    ).toBe(1);
    expect(lines).toEqual(["receipt is in progress"]);
    expect(f.state.getPrCommand(key)).toEqual(before);
  } finally {
    clock.mockRestore();
    await f.cleanup();
  }
});

test("retry revokes an expired eyes-listing owner before re-arming terminal delivery", async () => {
  const f = await serviceFixture();
  const entered = controlledWork();
  const listing = controlledWork<never>();
  f.provider.listIssueCommentReactions = async () => {
    entered.resolve();
    return listing.promise;
  };
  const opts = {
    state: f.state,
    vcs: f.provider,
    ref: { repo: f.key.repo, number: f.key.pr },
    post: true,
    dryRun: false,
    expectedBotLogin: "revu[bot]",
    now: f.clock.now,
  };
  const pending = addCommandEyes(opts, f.key.comment_id, () => true);
  try {
    await entered.promise;
    const command = {
      ...f.key,
      command: "review",
      actor: "owner",
      target_head: f.pr.head_sha,
      body_digest: "c".repeat(64),
      created_at: f.at,
      claim_token: "poll",
    };
    expect(f.state.claimPrCommand(command)).toBe(true);
    expect(f.state.markPrCommandDispatched({ prepared_head: "a".repeat(40), ...command, now: f.at })).toBe(
      true,
    );
    expect(f.state.finishPrCommand({ ...command, status: "completed", reply: "Reviewed" })).toBe(true);
    f.state.recordPrCommandDeliveryError({ ...f.key, error: "HTTP 403", stuck: true });
    const effectKey = { ...f.key, effect: "eyes-add" };
    const before = f.state.getCommandEffect(effectKey);
    // A fresh G lease must prevent recovery without changing either state record.
    expect(f.state.retryPrCommandDelivery(f.key)).toBe(false);
    expect(f.state.getCommandEffect(effectKey)).toEqual(before);
    // Advancing the virtual lifecycle clock does not run real heartbeat timers.
    await f.clock.advance(10 * 60_000 + 1);
    const lines: string[] = [];
    expect(
      await runWebhookRetry("o/r", "1", "123", {
        state: f.state,
        stdout: (line) => lines.push(line),
      }),
    ).toBe(0);
    expect(lines).toEqual(["Receipt delivery re-armed; command will not rerun."]);
    const rearmed = f.state.getCommandEffect(effectKey);
    const receipt = f.state.getPrCommand(f.key);
    const reaction = f.state.getPrCommandReaction({ ...f.key, content: "eyes" });
    expect(rearmed).toMatchObject({ attempts: 0, next_at: null, stuck_at: null, error: null });
    listing.reject(Object.assign(new Error("HTTP 403"), { status: 403 }));
    await pending;
    expect(f.state.getCommandEffect(effectKey)).toEqual(rearmed);
    expect(f.state.getPrCommand(f.key)).toEqual(receipt);
    expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })).toEqual(reaction);
    expect(f.effects).toEqual([]);
    // The successor receives a new authorized attempt, not the suspended callback's failure.
    f.provider.listIssueCommentReactions = async () => [];
    await addCommandEyes(opts, f.key.comment_id, () => true);
    expect(f.state.getCommandEffect(effectKey)).toMatchObject({ attempts: 1, stuck_at: null, error: null });
    expect(f.state.getCommandEffect(effectKey)?.next_at).toBeTruthy();
    expect(f.effects).toEqual(["eyes"]);
    expect(f.state.getPrCommand(f.key)?.dispatched_at).toBe(receipt?.dispatched_at);
  } finally {
    listing.reject(Object.assign(new Error("HTTP 403"), { status: 403 }));
    await pending;
    f.state.close();
  }
});

test("retry atomically rejects a delivery lease renewed after the CLI reads the receipt", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(at);
  const f = await fixture();
  f.raw.run("UPDATE pr_commands SET delivery_claimed_at = ?", ["2026-10-29T11:49:59.000Z"]);
  const get = f.state.getPrCommand.bind(f.state);
  const read = spyOn(f.state, "getPrCommand").mockImplementation((input) => {
    const receipt = get(input);
    f.raw.run("UPDATE pr_commands SET delivery_claimed_at = ?", [new Date(at).toISOString()]);
    return receipt;
  });
  const lines: string[] = [];
  try {
    expect(
      await runWebhookRetry("o/r", "7", "42", { state: f.state, stdout: (line) => lines.push(line) }),
    ).toBe(1);
    expect(lines).toEqual(["receipt is in progress"]);
    expect(get(key)).toMatchObject({
      delivery_owner: "dead",
      delivery_error: "permission denied",
      delivery_attempts: 1,
    });
    expect(get(key)?.stuck_at).toBeTruthy();
  } finally {
    read.mockRestore();
    clock.mockRestore();
    await f.cleanup();
  }
});
