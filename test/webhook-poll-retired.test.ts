import { Database } from "bun:sqlite";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCommandHost } from "../src/cli/command-host.ts";
import { processPrCommand } from "../src/feedback/command-executor.ts";
import { StateDb } from "../src/state/db.ts";
import { acknowledgeWebhook } from "../src/webhook/acknowledgement.ts";
import { pollClaimAllowed, pollDispatchPolicy } from "../src/webhook/lifecycle.ts";
import { WEBHOOK_FINISHED_STATUSES, WEBHOOK_LIFECYCLE, WEBHOOK_STATUSES } from "../src/webhook/types.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

const at = "2026-10-31T00:00:00.000Z";
afterEach(() => setSystemTime());

for (const status of WEBHOOK_STATUSES)
  test(`poll claim and dispatch agree for webhook ${status}`, async () => {
    setSystemTime(new Date(at));
    const dir = await mkdtemp(join(tmpdir(), "revu-poll-retired-"));
    const path = join(dir, "state.db");
    const state = await StateDb.open(path);
    const raw = new Database(path);
    const key = { repo: "o/r", pr: 1, comment_id: "123" };
    const claim = {
      ...key,
      command: "review",
      actor: "owner",
      target_head: "a".repeat(40),
      body_digest: "c".repeat(64),
      created_at: at,
      claim_token: "poll",
    };
    try {
      state.admitWebhookDelivery({
        ...key,
        delivery_id: "d",
        event: "issue_comment",
        actor: "owner",
        command: "review",
        body_digest: claim.body_digest,
        created_at: at,
        received_at: at,
      });
      const terminal = WEBHOOK_LIFECYCLE[status] === "finished";
      const acknowledged = status === "queued";
      raw.run(
        `UPDATE webhook_deliveries SET status = ?, acknowledged_at = ?, retry_phase = ?,
        next_attempt_at = ?, worker_owner = ? WHERE delivery_id = 'd'`,
        [
          status,
          acknowledged ? at : null,
          terminal ? "cleanup" : acknowledged ? "execution" : "authorization",
          terminal ? "2026-10-31T00:01:00.000Z" : null,
          status === "running" ? "worker" : null,
        ],
      );
      state.recordPrCommandReactionIntent({ ...key, content: "eyes" });
      const before = state.getWebhookDelivery("d");
      const eyesBefore = state.getPrCommandReaction({ ...key, content: "eyes" });
      const allowed = terminal || acknowledged;
      expect(pollClaimAllowed(before, at)).toBe(allowed);
      expect(pollDispatchPolicy(before, at)).toBe(terminal ? "receipt" : allowed ? "dispatch" : "release");
      expect(state.claimPrCommand(claim)).toBe(allowed);
      if (allowed) {
        expect(
          state.markPrCommandDispatched({
            prepared_head: "a".repeat(40),
            ...claim,
            claim_token: "stale",
            now: at,
          }),
        ).toBe(false);
        expect(state.getWebhookDelivery("d")).toEqual(before);
        expect(state.markPrCommandDispatched({ prepared_head: "a".repeat(40), ...claim, now: at })).toBe(
          true,
        );
        expect(state.getPrCommand(key)?.dispatched_at).toBe(at);
        if (terminal) expect(state.getWebhookDelivery("d")).toEqual(before);
      } else {
        expect(state.getPrCommand(key)).toBeNull();
        expect(state.getWebhookDelivery("d")).toEqual(before);
      }
      expect(state.getPrCommandReaction({ ...key, content: "eyes" })).toEqual(eyesBefore);
    } finally {
      raw.close();
      state.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

for (const historyStatus of [null, ...WEBHOOK_FINISHED_STATUSES]) {
  for (const effect of ["runner", "review-post", "prompt-publication"] as const) {
    test(`receipt-only ${effect} deadline uses C evidence (${historyStatus ?? "no W"})`, async () => {
      const f = await serviceFixture();
      setSystemTime(new Date(f.at));
      const raw = (f.state as unknown as { db: Database }).db;
      const claim = {
        ...f.key,
        command: effect === "prompt-publication" ? "fix" : "review",
        actor: "owner",
        target_head: f.pr.head_sha,
        body_digest: "c".repeat(64),
        created_at: f.at,
        claim_token: "poll-token",
      };
      try {
        if (historyStatus) {
          f.enqueue();
          raw.run(
            `UPDATE webhook_deliveries SET status = ?, retry_phase = 'cleanup',
            created_at = ?, dispatched_at = ? WHERE delivery_id = 'd'`,
            [historyStatus, "2000-01-01T00:00:00.000Z", f.at],
          );
          f.state.recordPrCommandReactionIntent({ ...f.key, content: "eyes" });
        }
        const history = f.state.getCommandWebhook(f.key);
        const eyes = f.state.getPrCommandReaction({ ...f.key, content: "eyes" });
        expect(f.state.claimPrCommand(claim)).toBe(true);
        const deadline = new Date(Date.parse(f.at) + 86_400_000).toISOString();
        expect(
          f.state.markPrCommandDispatched({
            prepared_head: "a".repeat(40),
            ...claim,
            claim_token: "wrong",
            now: deadline,
            effect,
          }),
        ).toBe(false);
        expect(() =>
          f.state.markPrCommandDispatched({ prepared_head: "a".repeat(40), ...claim, now: deadline, effect }),
        ).toThrow("Could not start within 24h");
        expect(f.state.getPrCommand(f.key)?.dispatched_at).toBeNull();
        const started = new Date(Date.parse(deadline) - 1).toISOString();
        expect(
          f.state.markPrCommandDispatched({ prepared_head: "a".repeat(40), ...claim, now: started, effect }),
        ).toBe(true);
        expect(
          f.state.markPrCommandDispatched({ prepared_head: "a".repeat(40), ...claim, now: deadline, effect }),
        ).toBe(true);
        expect(f.state.getPrCommand(f.key)?.dispatched_at).toBe(started);
        expect(f.state.getCommandWebhook(f.key)).toEqual(history);
        expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })).toEqual(eyes);
      } finally {
        f.state.close();
      }
    });
  }
}

test("poll executes a newly authorized review after four webhook permission lookup failures", async () => {
  const f = await serviceFixture();
  const repo = f.config.repos[0];
  if (!repo) throw new Error("missing repository");
  f.comment.author_association = "NONE";
  f.provider.collaboratorPermission = async () => {
    throw new Error("offline");
  };
  f.enqueue();
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      const now = new Date(f.clock.now()).toISOString();
      const delivery = f.state.claimWebhookDelivery({ delivery_id: "d", owner: "worker", lane: "ack", now });
      if (!delivery) throw new Error("missing acknowledgement claim");
      await acknowledgeWebhook(
        {
          state: f.state,
          vcs: f.provider,
          maxCommandAgeHours: 24,
          expectedBotLogin: "revu[bot]",
          now: f.clock.now,
        },
        delivery,
        { owner: "worker", signal: new AbortController().signal, owns: () => true },
      );
      const due = f.state.getWebhookDelivery("d")?.next_attempt_at;
      if (attempt < 3) {
        if (!due) throw new Error("missing authorization retry");
        await f.clock.advance(Date.parse(due) - f.clock.now());
      }
    }
    const retired = f.state.getWebhookDelivery("d");
    expect(retired?.status).toBe("untrusted");
    expect(f.state.getPrCommand(f.key)).toBeNull();
    expect(f.effects).toEqual([]);
    f.provider.collaboratorPermission = async () => "write";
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
      const result = await processPrCommand({ ...host.opts, now: f.clock.now }, f.comment);
      expect(result.reviewRan).toBe(true);
      expect(f.effects.filter((effect) => effect === "run")).toHaveLength(1);
      expect(f.state.getPrCommand(f.key)?.status).toBe("completed");
      expect(f.state.getPrCommand(f.key)?.dispatched_at).toBe(new Date(f.clock.now()).toISOString());
      expect(f.state.getWebhookDelivery("d")).toEqual(retired);
    } finally {
      host.release();
    }
  } finally {
    f.state.close();
  }
});
