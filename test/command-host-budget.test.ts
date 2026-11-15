import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { buildCommandHost as buildPollHost } from "../src/cli/command-host.ts";
import { processPrCommand } from "../src/feedback/command-executor.ts";
import { buildCommandHost as buildWebhookHost } from "../src/feedback/command-host.ts";
import { webhookClaimFence } from "../src/webhook/lifecycle.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

afterEach(() => setSystemTime());

for (const lane of ["poll", "webhook"] as const) {
  for (const ledger of ["exhausted", "incomplete", "open", "dispatched"] as const) {
    test(`${lane} model-free POST checks live ${ledger} accounting before committing dispatch`, async () => {
      const f = await serviceFixture();
      setSystemTime(f.clock.now());
      f.config.poll.max_daily_cost_usd = 10;
      const repo = f.config.repos[0];
      if (!repo) throw new Error("missing repo");
      const at = () => new Date(f.clock.now()).toISOString();
      const accounting = () => f.state.dailyRunCostAccounting({ repo: f.pr.repo, now: at() });
      const attempts = spyOn(f.state, "claimReviewAttempt");
      const commits = spyOn(f.state, "commitCommandSpend");
      const dispatches: string[] = [];
      const succeeds = ledger === "open" || ledger === "dispatched";
      let runId: string | undefined;
      let execution: ReturnType<typeof f.state.claimWebhookDelivery> = null;
      let token = "";
      if (lane === "webhook") {
        f.enqueue();
        const ack = f.state.claimWebhookDelivery({
          delivery_id: "d",
          owner: "worker",
          lane: "ack",
          now: at(),
        });
        expect(ack).toBeTruthy();
        f.state.recordWebhookHead({
          ...webhookClaimFence(ack),
          delivery_id: "d",
          owner: "worker",
          head: f.pr.head_sha,
        });
        expect(
          f.state.transitionWebhookDelivery({
            ...webhookClaimFence(ack),
            delivery_id: "d",
            owner: "worker",
            status: "queued",
            now: at(),
          }),
        ).toBe(true);
        execution = f.state.claimWebhookDelivery({
          delivery_id: "d",
          owner: "worker",
          lane: "execution",
          now: at(),
        });
        expect(execution).toBeTruthy();
      }
      const buildHost = lane === "poll" ? buildPollHost : buildWebhookHost;
      const host = buildHost({
        ...f,
        repo,
        repoPath: ".",
        expectedBotLogin: "revu[bot]",
        canSpend: () => {
          expect(accounting()).toEqual({ cost_usd: 0, cost_complete: true });
          return true;
        },
        ...(lane === "webhook"
          ? {
              claimCommand: (input: Parameters<typeof f.state.claimPrCommand>[0]) =>
                f.state.claimWebhookPrCommand({
                  ...input,
                  ...webhookClaimFence(execution),
                  delivery_id: "d",
                  owner: "worker",
                }),
              onDispatch: (effect: "runner" | "review-post" | "prompt-publication") => {
                dispatches.push("worker-dispatch");
                expect(
                  f.state.markWebhookDispatched({
                    prepared_head: "a".repeat(40),
                    ...webhookClaimFence(execution),
                    delivery_id: "d",
                    owner: "worker",
                    now: at(),
                    effect,
                  }),
                ).toBe(true);
              },
            }
          : {}),
        deps: {
          now: at,
          review: async (options) => {
            runId = options.runId;
            if (!runId) throw new Error("missing run id");
            token = f.state.getPrCommand(f.key)?.claim_token ?? "";
            // Preparation creates an incomplete checkpoint, not execution. It
            // must be excluded, while another run's late spend must be included.
            f.state.startRun({ id: runId, repo: f.pr.repo, mode: "pr", started_at: at() });
            if (ledger === "dispatched") {
              if (!options.wrapRunner) throw new Error("missing runner wrapper");
              await options
                .wrapRunner(f.runner, "a".repeat(40))
                .run({ agent: "reviewer", cwd: ".", prompt: "" });
            }
            f.state.startRun({ id: "other", repo: f.pr.repo, mode: "pr", started_at: at() });
            if (ledger !== "incomplete")
              f.state.finishRun("other", { cost_usd: ledger === "open" ? 9 : 10, cost_complete: true });
            try {
              options.onBeforeReviewPost?.("a".repeat(40));
              expect(f.state.getPrCommand(f.key)?.dispatched_at).toBeTruthy();
              expect(f.state.getPrState(f.pr.repo, f.pr.number)?.last_attempted_sha).toBe(f.pr.head_sha);
              f.effects.push("review-post");
              return { exitCode: 0, posted: true, findings: 0, inline: 0, overflow: 0 };
            } finally {
              f.state.finishRun(runId, { cost_usd: 0, cost_complete: true });
            }
          },
        },
      });
      try {
        const result = await processPrCommand(host.opts, f.comment);
        expect(result.reviewRan).toBe(succeeds);
        const receipt = f.state.getPrCommand(f.key);
        expect(receipt?.status).toBe(succeeds ? "completed" : "failed");
        if (succeeds) {
          expect(f.effects).toContain("review-post");
          expect(attempts).toHaveBeenCalledTimes(1);
          expect(commits).toHaveBeenCalledTimes(1);
          expect(dispatches).toEqual(lane === "webhook" ? ["worker-dispatch"] : []);
        } else {
          expect(f.effects).not.toContain("review-post");
          expect(dispatches).toEqual([]);
          expect(attempts).not.toHaveBeenCalled();
          expect(commits).not.toHaveBeenCalled();
          expect(receipt?.dispatched_at).toBeNull();
          expect(f.state.getPrState(f.pr.repo, f.pr.number)?.last_attempted_sha ?? null).toBeNull();
          expect(receipt?.reply).toContain("Daily dollar budget");
          if (lane === "webhook") expect(f.state.getWebhookDelivery("d")?.dispatched_at).toBeNull();
          // Rejection/crash recovery cannot manufacture a committed boundary.
          expect(
            f.state.markPrCommandDispatched({
              prepared_head: "a".repeat(40),
              ...f.key,
              claim_token: token,
              now: at(),
            }),
          ).toBe(false);
        }
      } finally {
        attempts.mockRestore();
        commits.mockRestore();
        host.release();
        f.state.close();
      }
    });
  }
}
