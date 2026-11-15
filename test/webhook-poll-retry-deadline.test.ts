import type { Database } from "bun:sqlite";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { buildCommandHost } from "../src/cli/command-host.ts";
import { processPrCommands } from "../src/feedback/command-executor.ts";
import {
  pollClaimAllowed,
  pollDispatchPolicy,
  transitionDelivery,
  webhookClaimFence,
} from "../src/webhook/lifecycle.ts";
import { WEBHOOK_LIFECYCLE, WEBHOOK_STATUSES } from "../src/webhook/types.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

afterEach(() => setSystemTime());

for (const existingReceipt of [false, true])
  test(`a later deferred delivery gates poll ${existingReceipt ? "dispatch" : "claim"} until due`, async () => {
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
      if (existingReceipt) expect(f.state.claimPrCommand(claim)).toBe(true);
      f.enqueue("a-old");
      f.enqueue("z-later");
      const due = new Date(f.clock.now() + 600_000).toISOString();
      raw.run(
        `UPDATE webhook_deliveries SET status = 'queued', acknowledged_at = ?,
        retry_phase = 'execution'`,
        [f.at],
      );
      raw.run(
        `UPDATE webhook_deliveries SET status = 'deferred', next_attempt_at = ?
        WHERE delivery_id = 'z-later'`,
        [due],
      );
      const before = f.state.listWebhookDeliveries({ limit: 10 });
      const receipt = f.state.getPrCommand(f.key);
      expect(f.state.claimPrCommand(claim)).toBe(false);
      expect(f.state.markPrCommandDispatched({ prepared_head: "a".repeat(40), ...claim, now: f.at })).toBe(
        false,
      );
      expect(f.state.getPrCommand(f.key)).toBeNull();
      expect(receipt?.dispatched_at ?? null).toBeNull();
      expect(f.state.listWebhookDeliveries({ limit: 10 })).toEqual(before);
      setSystemTime(new Date(due));
      expect(f.state.claimPrCommand(claim)).toBe(true);
      // Dispatch selection and CAS use the supplied lifecycle clock, not wall time.
      setSystemTime(new Date(f.at));
      expect(f.state.markPrCommandDispatched({ prepared_head: "a".repeat(40), ...claim, now: due })).toBe(
        true,
      );
      expect(f.state.markPrCommandDispatched({ prepared_head: "a".repeat(40), ...claim, now: due })).toBe(
        true,
      );
      expect(f.state.getPrCommand(f.key)?.dispatched_at).toBe(due);
    } finally {
      f.state.close();
    }
  });

for (const status of WEBHOOK_STATUSES)
  for (const offset of [-60_000, 0, 60_000])
    for (const receiptState of ["absent", "claimed", "dispatched", "completed"] as const)
      test(`poll retry table: ${status}, due ${offset}, C ${receiptState}`, async () => {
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
          if (receiptState !== "absent") expect(f.state.claimPrCommand(claim)).toBe(true);
          if (receiptState === "dispatched")
            expect(
              f.state.markPrCommandDispatched({ prepared_head: "a".repeat(40), ...claim, now: f.at }),
            ).toBe(true);
          if (receiptState === "completed")
            raw.run("UPDATE pr_commands SET status = 'completed', claim_token = NULL");
          f.enqueue();
          const finished = WEBHOOK_LIFECYCLE[status] === "finished";
          raw.run(
            `UPDATE webhook_deliveries SET status = ?, acknowledged_at = ?, retry_phase = ?,
            next_attempt_at = ?, worker_owner = ? WHERE delivery_id = 'd'`,
            [
              status,
              f.at,
              finished ? "cleanup" : "execution",
              new Date(f.clock.now() + offset).toISOString(),
              status === "running" ? "worker" : null,
            ],
          );
          const beforeW = f.state.getWebhookDelivery("d");
          const beforeC = f.state.getPrCommand(f.key);
          const notDue = status === "deferred" && offset > 0;
          const allowed = finished || status === "queued" || (status === "deferred" && !notDue);
          const policy = finished ? "receipt" : notDue ? "not-due" : allowed ? "dispatch" : "release";
          expect(pollClaimAllowed(beforeW, f.at)).toBe(allowed);
          expect(pollDispatchPolicy(beforeW, f.at)).toBe(policy);
          if (notDue && beforeW)
            expect(() =>
              transitionDelivery(
                { delivery: beforeW, receiptStatus: "claimed" },
                { type: "dispatch", lane: "poll" },
                f.at,
              ),
            ).toThrow("Dispatch requires an acknowledged execution claim");
          expect(f.state.claimPrCommand(claim)).toBe(receiptState === "absent" && allowed);
          // Rejected admission cannot mutate either existing receipt or queue evidence.
          expect(f.state.getWebhookDelivery("d")).toEqual(beforeW);
          if (receiptState !== "absent" || !allowed) expect(f.state.getPrCommand(f.key)).toEqual(beforeC);
          const dispatchBefore = f.state.getPrCommand(f.key);
          const dispatched = f.state.markPrCommandDispatched({
            prepared_head: "a".repeat(40),
            ...claim,
            now: f.at,
          });
          expect(dispatched).toBe(receiptState === "dispatched" || (receiptState !== "completed" && allowed));
          if (notDue || finished || receiptState === "dispatched" || receiptState === "completed") {
            expect(f.state.getWebhookDelivery("d")).toEqual(beforeW);
            if (!dispatched)
              expect(f.state.getPrCommand(f.key)).toEqual(
                notDue && receiptState === "claimed" ? null : dispatchBefore,
              );
          }
        } finally {
          f.state.close();
        }
      });

for (const phase of ["execution", "metadata"] as const)
  test(`poll respects a ten-minute webhook ${phase} deferral and executes once when due`, async () => {
    const f = await serviceFixture();
    setSystemTime(f.clock.now());
    const raw = (f.state as unknown as { db: Database }).db;
    const repo = f.config.repos[0];
    if (!repo) throw new Error("missing repository");
    const host = buildCommandHost({
      config: f.config,
      repo,
      repoPath: ".",
      pr: f.pr,
      provider: f.provider,
      state: f.state,
      expectedBotLogin: "revu[bot]",
      deps: {
        now: () => new Date(f.clock.now()).toISOString(),
        runner: f.runner,
        review: async (input) => {
          if (!input.wrapRunner) throw new Error("missing runner wrapper");
          await input.wrapRunner(f.runner, "a".repeat(40)).run({ agent: "reviewer", cwd: ".", prompt: "" });
          return { exitCode: 0, posted: false, findings: 0, inline: 0, overflow: 0 };
        },
      },
    });
    try {
      f.enqueue();
      raw.run(
        `UPDATE webhook_deliveries SET status = 'queued', acknowledged_at = ?,
      acknowledged_head = ?, retry_phase = ?, attempts = 2 WHERE delivery_id = 'd'`,
        [f.at, f.pr.head_sha, phase],
      );
      const running = f.state.claimWebhookDelivery({
        delivery_id: "d",
        owner: "worker",
        lane: "execution",
        now: f.at,
      });
      if (!running) throw new Error("missing execution claim");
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
          ...webhookClaimFence(running),
        }),
      ).toBe(true);
      expect(f.state.releaseUndispatchedPrCommand(claim)).toBe(true);
      expect(
        f.state.transitionWebhookDelivery({
          delivery_id: "d",
          owner: "worker",
          ...webhookClaimFence(running),
          status: "deferred",
          phase,
          now: f.at,
        }),
      ).toBe(true);
      const cutoff = new Date(Date.parse(f.at) - 1_000).toISOString();
      f.state.initializeCommandCutoff({
        repo: f.key.repo,
        number: f.key.pr,
        since: cutoff,
        since_id: "0",
        after_id: "0",
      });
      f.provider.listIssueComments = async () => [f.comment];
      const cursor = f.state.getPrState(f.key.repo, f.key.pr)?.commands_since;
      const deferred = f.state.getWebhookDelivery("d");
      expect(deferred?.next_attempt_at).toBe(new Date(f.clock.now() + 600_000).toISOString());
      await f.clock.advance(60_000);
      setSystemTime(f.clock.now());
      await processPrCommands({ ...host.opts, now: f.clock.now });
      expect(f.state.getPrCommand(f.key)).toBeNull();
      expect(f.state.getPrState(f.key.repo, f.key.pr)?.commands_since).toBe(cursor);
      expect(f.state.getWebhookDelivery("d")).toEqual(deferred);
      expect(f.effects).not.toContain("run");
      expect(f.effects).not.toContain("reply");
      await f.clock.advance(540_001);
      setSystemTime(f.clock.now());
      expect((await processPrCommands({ ...host.opts, now: f.clock.now })).reviewRan).toBe(true);
      await processPrCommands({ ...host.opts, now: f.clock.now });
      expect(f.effects.filter((effect) => effect === "run")).toHaveLength(1);
      expect(f.state.getPrCommand(f.key)?.status).toBe("completed");
      expect(f.state.getPrCommand(f.key)?.dispatched_at).toBe(new Date(f.clock.now()).toISOString());
    } finally {
      host.release();
      f.state.close();
    }
  });
