import type { Database } from "bun:sqlite";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { removeCommandEyes } from "../src/feedback/command-reactions.ts";
import { acknowledgeWebhook } from "../src/webhook/acknowledgement.ts";
import { selectCommandWebhook } from "../src/webhook/lifecycle.ts";
import { startWebhookService } from "../src/webhook/service.ts";
import type { WebhookDeliveryStatus } from "../src/webhook/types.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

afterEach(() => setSystemTime());

const cases: { name: string; statuses: WebhookDeliveryStatus[]; selected: number; cleanup: boolean }[] = [
  {
    name: "observed plus cancelled with eyes",
    statuses: ["observed", "cancelled"],
    selected: 1,
    cleanup: true,
  },
  {
    name: "observed plus untrusted with eyes",
    statuses: ["observed", "untrusted"],
    selected: 1,
    cleanup: true,
  },
  { name: "finished plus expired with eyes", statuses: ["done", "expired"], selected: 1, cleanup: true },
  {
    name: "two retired with cleanup on one",
    statuses: ["cancelled", "untrusted"],
    selected: 1,
    cleanup: true,
  },
  { name: "live plus retired", statuses: ["queued", "cancelled"], selected: 0, cleanup: false },
  { name: "retired plus live", statuses: ["cancelled", "queued"], selected: 1, cleanup: false },
];

for (const row of cases) {
  test(`comment-key cleanup selection: ${row.name}`, async () => {
    const f = await serviceFixture();
    setSystemTime(new Date(f.at));
    const raw = (f.state as unknown as { db: Database }).db;
    try {
      // Equal timestamps and reverse insertion exercise the stable delivery-id tie break.
      for (const index of [1, 0]) {
        f.enqueue(`d${index}`);
        const status = row.statuses[index];
        if (!status) throw new Error("missing test status");
        raw.run(
          "UPDATE webhook_deliveries SET status = ?, acknowledged_at = ?, retry_phase = ? WHERE delivery_id = ?",
          [
            status,
            index === row.selected || row.statuses[index] === "queued" ? f.at : null,
            index === row.selected && row.cleanup ? "cleanup" : "execution",
            `d${index}`,
          ],
        );
      }
      f.state.recordPrCommandReactionIntent({ ...f.key, content: "eyes" });
      f.state.recordPrCommandReactionAdded({ ...f.key, content: "eyes", reaction_id: "4" });
      expect(f.state.getCommandWebhook(f.key)?.delivery_id).toBe(`d${row.selected}`);
      const readerKey = { ...f.key, owner: "different-callback-lane" };
      expect(f.state.getCommandWebhook(readerKey)?.delivery_id).toBe(`d${row.selected}`);
      const deliveries = f.state.listWebhookDeliveries({});
      for (const ordered of [deliveries, [...deliveries].reverse()]) {
        expect(selectCommandWebhook(ordered, null, true)?.delivery_id).toBe(`d${row.selected}`);
        // With a C, finished history is not a source of effect authority.
        const withReceipt = selectCommandWebhook(ordered, { status: "claimed" }, true);
        expect(withReceipt?.delivery_id).toBe(row.cleanup ? "d0" : `d${row.selected}`);
        expect(selectCommandWebhook(ordered, null, false)?.delivery_id).toBe(
          row.cleanup ? "d0" : `d${row.selected}`,
        );
      }
      expect(f.state.listCommandEyesWork(f.at)).toEqual(row.cleanup ? [f.key] : []);
      expect(f.state.listWebhookEyesCleanup(f.at).map((d) => d.delivery_id)).toEqual(
        row.cleanup ? [`d${row.selected}`] : [],
      );
      const history = f.state.listWebhookDeliveries({});
      expect(
        await removeCommandEyes(
          {
            post: true,
            state: f.state,
            vcs: f.provider,
            ref: f.pr,
            expectedBotLogin: "revu[bot]",
            now: f.clock.now,
          },
          f.key.comment_id,
          () => true,
        ),
      ).toBe(row.cleanup);
      expect(f.effects.includes("delete")).toBe(row.cleanup);
      expect(!!f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.removed_at).toBe(row.cleanup);
      expect(f.state.listWebhookDeliveries({})).toEqual(history);
      expect(f.state.getPrCommand(f.key)).toBeNull();
    } finally {
      f.state.close();
    }
  });
}

test("silent cleanup window and stuck diagnostic use the same selected retirement under the effect CAS", async () => {
  const f = await serviceFixture();
  setSystemTime(new Date(f.at));
  const raw = (f.state as unknown as { db: Database }).db;
  try {
    f.enqueue("a-observed");
    raw.run("UPDATE webhook_deliveries SET status = 'observed', updated_at = ?", [
      new Date(Date.parse(f.at) - 3 * 86_400_000).toISOString(),
    ]);
    f.enqueue("b-retired");
    raw.run(
      "UPDATE webhook_deliveries SET status = 'cancelled', retry_phase = 'cleanup' WHERE delivery_id = 'b-retired'",
    );
    f.state.recordPrCommandReactionIntent({ ...f.key, content: "eyes" });
    f.state.recordPrCommandReactionAdded({ ...f.key, content: "eyes", reaction_id: "4" });
    const effect = { ...f.key, effect: "eyes-delete", owner: "effects", at: f.at };
    expect(f.state.prepareCommandEffect(effect)).toBe(false);
    expect(f.state.acquireCommandEffects(effect)).toBe(true);
    expect(f.state.prepareCommandEffect(effect)).toBe(true);
    expect(f.state.getCommandEffect(effect)?.started_at).toBe(f.at);
    f.state.failCommandEffect({ ...effect, error: "Cleanup stuck; repair access", stuck: true });
    expect(f.state.getWebhookDelivery("a-observed")?.last_error).toBeNull();
    expect(f.state.getWebhookDelivery("b-retired")?.last_error).toBe("Cleanup stuck; repair access");
    expect(f.state.listCommandEyesWork(f.at)).toEqual([]);
    expect(f.state.pruneWebhookDeliveries(new Date(Date.parse(f.at) + 31 * 86_400_000).toISOString())).toBe(
      0,
    );
  } finally {
    f.state.close();
  }
});

test("maintenance removes silently cancelled eyes behind an older observation", async () => {
  const f = await serviceFixture();
  setSystemTime(new Date(f.at));
  const raw = (f.state as unknown as { db: Database }).db;
  try {
    f.enqueue("a-observed");
    raw.run("UPDATE webhook_deliveries SET status = 'observed' WHERE delivery_id = 'a-observed'");
    f.enqueue("b-accepted");
    const delivery = f.state.claimWebhookDelivery({
      delivery_id: "b-accepted",
      lane: "ack",
      owner: "worker",
      now: f.at,
    });
    if (!delivery) throw new Error("missing ack claim");
    await acknowledgeWebhook(
      {
        state: f.state,
        vcs: f.provider,
        expectedBotLogin: "revu[bot]",
        maxCommandAgeHours: 24,
        now: f.clock.now,
      },
      delivery,
      { owner: "worker", owns: () => true, signal: new AbortController().signal },
    );
    expect(f.effects).toEqual(["eyes"]);
    expect(f.state.cancelQueuedWebhookDeliveries({ ...f.key, now: f.at })).toBe(1);
    expect(f.state.getWebhookDelivery("b-accepted")?.status).toBe("cancelled");
    const worker = startWebhookService({ ...f, owner: "worker", mode: "ack-only", now: f.clock.now });
    try {
      await f.clock.advance(60_000);
      expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.removed_at).toBeTruthy();
      expect(f.effects).toEqual(["eyes", "delete"]);
      expect(f.state.getPrCommand(f.key)).toBeNull();
      expect(f.state.getWebhookDelivery("a-observed")?.status).toBe("observed");
    } finally {
      await worker.stop();
    }
  } finally {
    f.state.close();
  }
});
