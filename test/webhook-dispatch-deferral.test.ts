import type { Database } from "bun:sqlite";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { buildCommandHost } from "../src/cli/command-host.ts";
import { processPrCommands } from "../src/feedback/command-executor.ts";
import { executeWebhook } from "../src/webhook/execution.ts";
import {
  POLL_DISPATCH_DEFERRAL_TABLE,
  pollClaimAllowed,
  pollDispatchDeferral,
  pollDispatchPolicy,
  webhookClaimFence,
} from "../src/webhook/lifecycle.ts";
import type { WebhookDelivery } from "../src/webhook/types.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

afterEach(() => setSystemTime());

for (const [reason, outcome] of Object.entries(POLL_DISPATCH_DEFERRAL_TABLE))
  test(`dispatch-deferral table ${reason} has an explicit released outcome`, () => {
    expect(outcome).toBe("released");
    expect(pollDispatchDeferral(reason as keyof typeof POLL_DISPATCH_DEFERRAL_TABLE)).toBe(outcome);
  });

for (const policy of ["dispatch", "receipt"] as const)
  test(`dispatch-deferral table excludes ${policy}`, () => {
    expect(pollDispatchDeferral(policy)).toBeNull();
  });

const reasons: Record<string, Partial<WebhookDelivery>> = {
  "awaiting acknowledgement": { status: "pending_ack", acknowledged_at: null, retry_phase: null },
  "worker owned": { status: "queued", worker_owner: "worker" },
  running: { status: "running", worker_owner: "worker" },
  unacknowledged: { status: "queued", acknowledged_at: null },
  "authorization phase": { status: "deferred", retry_phase: "authorization" },
  "cleanup phase": { status: "deferred", retry_phase: "cleanup" },
  "legacy null phase": { status: "queued", retry_phase: null },
  "execution not due": { status: "deferred", retry_phase: "execution" },
  "metadata not due": { status: "deferred", retry_phase: "metadata" },
};

for (const [reason, patch] of Object.entries(reasons))
  test(`dispatch deferral releases the unbound poll receipt: ${reason}`, async () => {
    const f = await serviceFixture();
    setSystemTime(f.clock.now());
    const raw = (f.state as unknown as { db: Database }).db;
    const claim = {
      ...f.key,
      command: "review",
      actor: "owner",
      target_head: f.pr.head_sha,
      body_digest: "c".repeat(64),
      created_at: f.at,
      claim_token: "poll",
    };
    try {
      expect(f.state.claimPrCommand(claim)).toBe(true);
      f.enqueue();
      const fields = {
        status: "queued",
        acknowledged_at: f.at,
        retry_phase: "execution",
        worker_owner: null,
        next_attempt_at: new Date(f.clock.now() + 1_200_000).toISOString(),
        ...patch,
      };
      raw.run(
        `UPDATE webhook_deliveries SET status = ?, acknowledged_at = ?, retry_phase = ?,
        worker_owner = ?, next_attempt_at = ?`,
        [
          fields.status,
          fields.acknowledged_at,
          fields.retry_phase,
          fields.worker_owner,
          fields.next_attempt_at,
        ],
      );
      const before = f.state.getWebhookDelivery("d");
      expect(pollClaimAllowed(before, f.at)).toBe(false);
      expect(["release", "not-due"]).toContain(pollDispatchPolicy(before, f.at));
      const beforeC = f.state.getPrCommand(f.key);
      expect(
        f.state.markPrCommandDispatched({
          prepared_head: "a".repeat(40),
          ...claim,
          claim_token: "stale",
          now: f.at,
        }),
      ).toBe(false);
      expect(f.state.getPrCommand(f.key)).toEqual(beforeC);
      expect(f.state.markPrCommandDispatched({ prepared_head: "a".repeat(40), ...claim, now: f.at })).toBe(
        false,
      );
      expect(f.state.getPrCommand(f.key)).toBeNull();
      expect(f.state.getWebhookDelivery("d")).toEqual(before);
      expect(
        f.state.listClaimedPrCommands(
          f.key.repo,
          f.key.pr,
          new Date(f.clock.now() + 1_200_000).toISOString(),
        ),
      ).toEqual([]);
    } finally {
      f.state.close();
    }
  });

test("poll dispatch rejects a bound webhook callback without releasing its receipt", async () => {
  const f = await serviceFixture();
  setSystemTime(f.clock.now());
  const raw = (f.state as unknown as { db: Database }).db;
  try {
    f.enqueue();
    raw.run(
      `UPDATE webhook_deliveries SET status = 'queued', acknowledged_at = ?,
      acknowledged_head = ?, retry_phase = 'execution'`,
      [f.at, f.pr.head_sha],
    );
    const delivery = f.state.claimWebhookDelivery({
      delivery_id: "d",
      owner: "worker",
      lane: "execution",
      now: f.at,
    });
    if (!delivery) throw new Error("missing webhook callback");
    const claim = {
      ...f.key,
      command: "review",
      actor: "owner",
      target_head: f.pr.head_sha,
      body_digest: "c".repeat(64),
      created_at: f.at,
      claim_token: "webhook",
    };
    expect(
      f.state.claimWebhookPrCommand({
        ...claim,
        delivery_id: "d",
        owner: "worker",
        ...webhookClaimFence(delivery),
      }),
    ).toBe(true);
    const beforeC = f.state.getPrCommand(f.key);
    const beforeW = f.state.getWebhookDelivery("d");
    expect(() =>
      f.state.markPrCommandDispatched({ prepared_head: "a".repeat(40), ...claim, now: f.at }),
    ).toThrow("webhook-owned");
    expect(f.state.getPrCommand(f.key)).toEqual(beforeC);
    expect(f.state.getWebhookDelivery("d")).toEqual(beforeW);
  } finally {
    f.state.close();
  }
});

for (const lane of ["poll", "webhook"] as const)
  test(`poll dispatch racing a future webhook deferral resumes exactly once via ${lane}`, async () => {
    const f = await serviceFixture();
    setSystemTime(f.clock.now());
    const raw = (f.state as unknown as { db: Database }).db;
    const repo = f.config.repos[0];
    if (!repo) throw new Error("missing repo");
    f.enqueue();
    raw.run(
      `UPDATE webhook_deliveries SET status = 'queued', acknowledged_at = ?,
      acknowledged_head = ?, retry_phase = 'execution', attempts = 3`,
      [f.at, f.pr.head_sha],
    );
    const cutoff = new Date(f.clock.now() - 1_000).toISOString();
    f.state.initializeCommandCutoff({
      repo: f.key.repo,
      number: f.key.pr,
      since: cutoff,
      since_id: "0",
      after_id: "0",
    });
    let callbacks = 0;
    const deps = {
      now: () => new Date(f.clock.now()).toISOString(),
      runner: f.runner,
      review: async (
        input: Parameters<
          NonNullable<NonNullable<Parameters<typeof buildCommandHost>[0]["deps"]>["review"]>
        >[0],
      ) => {
        callbacks++;
        if (callbacks === 1) {
          expect(f.state.getPrCommand(f.key)?.status).toBe("claimed");
          const racing = f.state.claimWebhookDelivery({
            delivery_id: "d",
            owner: "worker",
            lane: "execution",
            now: f.at,
          });
          if (!racing) throw new Error("missing racing webhook callback");
          // A failed callback/recovery defers W without owning the poll receipt.
          f.state.settleWebhookCallback({
            delivery_id: "d",
            owner: "worker",
            now: f.at,
            ...webhookClaimFence(racing),
          });
          expect(f.state.getWebhookDelivery("d")?.status).toBe("deferred");
        }
        if (!input.wrapRunner) throw new Error("missing runner wrapper");
        await input.wrapRunner(f.runner, "a".repeat(40)).run({ agent: "reviewer", cwd: ".", prompt: "" });
        return { exitCode: 0, posted: false, findings: 0, inline: 0, overflow: 0 };
      },
    };
    const host = buildCommandHost({
      config: f.config,
      repo,
      repoPath: ".",
      pr: f.pr,
      provider: f.provider,
      state: f.state,
      expectedBotLogin: "revu[bot]",
      deps,
    });
    f.provider.listIssueComments = async () => [f.comment];
    try {
      await processPrCommands({ ...host.opts, now: f.clock.now });
      const deferred = f.state.getWebhookDelivery("d");
      const due = deferred?.next_attempt_at;
      if (!due) throw new Error("missing durable retry due time");
      expect(Date.parse(due) - f.clock.now()).toBe(1_800_000);
      expect(f.state.getPrCommand(f.key)).toBeNull();
      expect(f.state.getPrState(f.key.repo, f.key.pr)?.commands_since).toBe(cutoff);
      expect(f.effects).not.toContain("run");
      expect(f.effects).not.toContain("reply");
      // Past the stale-claim threshold, maintenance/poll must not invent an interruption.
      await f.clock.advance(600_001);
      setSystemTime(f.clock.now());
      await processPrCommands({ ...host.opts, now: f.clock.now });
      expect(f.state.getPrCommand(f.key)).toBeNull();
      expect(f.state.getPrState(f.key.repo, f.key.pr)?.commands_since).toBe(cutoff);
      expect(f.state.getWebhookDelivery("d")).toEqual(deferred);
      expect(f.effects).not.toContain("reply");
      await f.clock.advance(Date.parse(due) - f.clock.now());
      setSystemTime(f.clock.now());
      if (lane === "webhook") {
        f.state.renewServiceLease({ name: "webhook-worker", owner: "worker", now: due });
        const delivery = f.state.claimWebhookDelivery({
          delivery_id: "d",
          owner: "worker",
          lane: "execution",
          now: due,
        });
        if (!delivery) throw new Error("missing resumed webhook claim");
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
              deps,
            },
          },
          delivery,
          { owner: "worker", signal: new AbortController().signal, owns: () => true },
        );
      }
      await processPrCommands({ ...host.opts, now: f.clock.now });
      await processPrCommands({ ...host.opts, now: f.clock.now });
      expect(callbacks).toBe(2);
      expect(f.effects.filter((effect) => effect === "run")).toHaveLength(1);
      expect(f.state.getPrCommand(f.key)).toMatchObject({ status: "completed", dispatched_at: due });
      expect(f.state.getPrCommand(f.key)?.reply).not.toMatch(/interrupt/i);
      expect(f.effects).not.toContain("confused");
      expect(f.state.getPrState(f.key.repo, f.key.pr)?.commands_since).toBe(f.comment.created_at);
    } finally {
      host.release();
      f.state.close();
    }
  });
