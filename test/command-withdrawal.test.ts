import { afterEach, expect, setSystemTime, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCommandHost } from "../src/cli/command-host.ts";
import { buildCommandHost as buildWebhookHost } from "../src/feedback/command-host.ts";
import { GhVcsProvider } from "../src/vcs/gh.ts";
import { VcsWriteNotDispatched, type VcsWriteOptions } from "../src/vcs/provider.ts";
import { acknowledgeWebhook } from "../src/webhook/acknowledgement.ts";
import { commandExecutionAllowed } from "../src/webhook/lifecycle.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

afterEach(() => setSystemTime());

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

for (const lane of ["poll", "webhook"] as const) {
  for (const effect of ["runner", "review", "thread", "reaction"] as const) {
    for (const withdrawal of ["retirement", "config-reload"] as const) {
      test(`${lane} ${withdrawal} fences ${effect} at transport dispatch and latches loss`, async () => {
        const f = await serviceFixture();
        setSystemTime(new Date(f.at));
        const repo = f.config.repos[0];
        if (!repo) throw new Error("missing repo");
        const dir = await mkdtemp(join(tmpdir(), "revu-withdrawal-"));
        const bin = join(dir, "gh.ts");
        const log = join(dir, "sent");
        // All reads are offline; a write reaching the child is the regression.
        await Bun.write(
          bin,
          `#!/usr/bin/env bun\nawait Bun.stdin.text();\nif (Bun.argv.includes('POST') || Bun.argv.includes('graphql')) await Bun.write(${JSON.stringify(log)}, 'sent');\nprocess.stdout.write('[]');\n`,
        );
        await chmod(bin, 0o755);
        const refreshing = deferred();
        const refreshed = deferred();
        let pause = false;
        const gh = new GhVcsProvider(bin, {
          tokenForRepo: async () => {
            if (pause) {
              refreshing.resolve();
              await refreshed.promise;
            }
            return "offline-token";
          },
        });
        const withdraw = () => {
          if (withdrawal === "config-reload") f.config.repos = [];
          else
            f.state.retireUnconfiguredWebhookRepositories({
              owner: "worker",
              configuredRepos: [],
              now: f.at,
            });
        };
        const build = lane === "poll" ? buildCommandHost : buildWebhookHost;
        const host = build({
          ...f,
          repo,
          repoPath: ".",
          deps: {
            review: async (options) => {
              if (!options.wrapRunner || !options.onBeforeReviewPost) throw new Error("missing fences");
              const runner = options.wrapRunner(f.runner, f.pr.head_sha);
              await runner.run({ agent: "reviewer", prompt: "", cwd: "." });
              expect(f.effects).toEqual(["run"]);
              if (effect === "runner") {
                withdraw();
                await expect(runner.run({ agent: "verifier", prompt: "", cwd: "." })).rejects.toThrow();
              } else {
                // Pass entry admission, then withdraw during asynchronous auth.
                options.onBeforeReviewPost(f.pr.head_sha);
                pause = true;
                const writeOptions: VcsWriteOptions = {
                  beforeWrite: () => options.onBeforeReviewPost?.(f.pr.head_sha),
                };
                const ref = { repo: f.pr.repo, number: f.pr.number };
                const pending =
                  effect === "review"
                    ? gh.postReview(ref, {
                        commitId: f.pr.head_sha,
                        event: "COMMENT",
                        comments: [
                          { fingerprint: "fp", path: "a.ts", line: 1, side: "RIGHT", body: "finding" },
                        ],
                        summaryMarkdown: "summary",
                        ...writeOptions,
                      })
                    : effect === "thread"
                      ? gh.reply(ref, "thread", "reply", writeOptions)
                      : gh.addIssueCommentReaction(ref, f.key.comment_id, "eyes", writeOptions);
                const result = pending.catch((error: unknown) => error);
                await refreshing.promise;
                withdraw();
                refreshed.resolve();
                expect(await result).toBeInstanceOf(VcsWriteNotDispatched);
                expect(await Bun.file(log).exists()).toBe(false);
              }
              expect(host.reviewSignal.aborted).toBe(true);
              f.config.repos = [repo];
              expect(() => options.onBeforeReviewPost?.(f.pr.head_sha)).toThrow();
              await expect(runner.run({ agent: "classifier", prompt: "", cwd: "." })).rejects.toThrow();
              expect(f.effects).toEqual(["run"]);
              return { exitCode: 0, posted: false, findings: 0, inline: 0, overflow: 0 };
            },
          },
        });
        try {
          f.enqueue();
          const delivery = f.state.claimWebhookDelivery({
            delivery_id: "d",
            owner: "worker",
            lane: "ack",
            now: f.at,
          });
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
          f.effects.length = 0;
          expect(host.opts.acquireReviewLease()).toBe(true);
          expect(
            f.state.claimPrCommand({
              ...f.key,
              claim_token: "active",
              command: "review",
              actor: "owner",
              target_head: f.pr.head_sha,
              body_digest: "c".repeat(64),
              created_at: f.at,
            }),
          ).toBe(true);
          host.opts.onClaim?.("active", f.key.comment_id);
          await host.opts.review({ profile: "standard", full: true, automatic: false });
        } finally {
          refreshed.resolve();
          host.release();
          f.state.close();
          await rm(dir, { recursive: true, force: true });
        }
      });
    }
  }
}

test("live execution policy gives withdrawal precedence without revoking ordinary delegation", () => {
  const receipt = { status: "claimed", stuck_at: null, claim_token: "live" } as const;
  expect(commandExecutionAllowed(receipt, null)).toBe(true);
  for (const status of ["superseded", "done", "cancelled", "untrusted", "expired", "observed"] as const) {
    expect(commandExecutionAllowed(receipt, { status })).toBe(true);
    expect(commandExecutionAllowed(receipt, { status, retirement_reason: "unconfigured" })).toBe(false);
  }
  expect(commandExecutionAllowed({ ...receipt, stuck_at: "2026-11-03T00:00:00.000Z" }, null)).toBe(false);
  expect(commandExecutionAllowed({ status: "completed" }, null)).toBe(false);
  expect(commandExecutionAllowed(null, null)).toBe(false);
});

for (const webhook of [false, true]) {
  for (const budget of [undefined, 10]) {
    for (const next of ["runner", "review-post", "prompt-publication"] as const) {
      test(`withdrawal fences active poll ${next}, webhook=${webhook}, budget=${budget}`, async () => {
        const f = await serviceFixture();
        setSystemTime(new Date(f.at));
        f.config.poll.max_daily_cost_usd = budget;
        const repo = f.config.repos[0];
        if (!repo) throw new Error("missing repo");
        const claim = { ...f.key, claim_token: "poll-claim" };
        let calls = 0;
        const host = buildCommandHost({
          ...f,
          repo,
          repoPath: ".",
          deps: {
            review: async (options) => {
              if (!options.wrapRunner) throw new Error("missing wrapper");
              const wrapped = options.wrapRunner(
                {
                  ...f.runner,
                  run: async (input) => {
                    calls++;
                    if (webhook) expect(f.state.getWebhookDelivery("d")?.status).toBe("superseded");
                    // Withdraw policy while the first dispatched Runner call is in flight.
                    await Promise.resolve();
                    f.state.retireUnconfiguredWebhookRepositories({
                      owner: "worker",
                      configuredRepos: [],
                      now: f.at,
                    });
                    return f.runner.run(input);
                  },
                },
                f.pr.head_sha,
              );
              await wrapped.run({ agent: "reviewer", prompt: "", cwd: "." });
              const retired = f.state.getPrCommand(f.key);
              const delivery = f.state.getWebhookDelivery("d");
              expect(retired).toMatchObject({
                status: "failed",
                claim_token: null,
                dispatched_at: f.at,
                stuck_at: f.at,
              });
              if (webhook)
                expect(delivery).toMatchObject({
                  status: "cancelled",
                  retirement_reason: "unconfigured",
                  dispatched_at: f.at,
                });
              if (next === "runner")
                await expect(wrapped.run({ agent: "verifier", prompt: "", cwd: "." })).rejects.toThrow(
                  "command execution ownership lost",
                );
              else if (next === "review-post")
                expect(() => options.onBeforeReviewPost?.(f.pr.head_sha)).toThrow(
                  "command execution ownership lost",
                );
              else
                expect(() => host.opts.beforePublication?.("prompt-publication")).toThrow(
                  "command execution ownership lost",
                );
              expect(host.reviewSignal.aborted).toBe(true);
              // Reconfiguration cannot resurrect this callback or alter retained evidence.
              f.state.retireUnconfiguredWebhookRepositories({
                owner: "worker",
                configuredRepos: [f.pr.repo],
                now: f.at,
              });
              expect(f.state.renewPrCommand(claim)).toBe(false);
              expect(
                f.state.markPrCommandDispatched({ ...claim, now: f.at, prepared_head: f.pr.head_sha }),
              ).toBe(false);
              expect(f.state.finishPrCommand({ ...claim, status: "completed", reply: "stale success" })).toBe(
                false,
              );
              await expect(wrapped.run({ agent: "classifier", prompt: "", cwd: "." })).rejects.toThrow(
                "command execution ownership lost",
              );
              expect(() => options.onBeforeReviewPost?.(f.pr.head_sha)).toThrow(
                "command execution ownership lost",
              );
              expect(f.state.getPrCommand(f.key)).toEqual(retired);
              expect(f.state.getWebhookDelivery("d")).toEqual(delivery);
              return { exitCode: 0, posted: false, findings: 0, inline: 0, overflow: 0 };
            },
          },
        });
        try {
          if (webhook) {
            f.enqueue();
            const delivery = f.state.claimWebhookDelivery({
              delivery_id: "d",
              owner: "worker",
              lane: "ack",
              now: f.at,
            });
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
          }
          expect(await host.opts.acquireReviewLease()).toBe(true);
          expect(
            f.state.claimPrCommand({
              ...claim,
              command: "review",
              actor: "owner",
              target_head: f.pr.head_sha,
              body_digest: "c".repeat(64),
              created_at: f.at,
            }),
          ).toBe(true);
          host.opts.onClaim?.(claim.claim_token, f.key.comment_id);
          await host.opts.review({ profile: "standard", full: true, automatic: false });
          expect(calls).toBe(1);
          expect(f.effects.filter((effect) => effect !== "eyes")).toEqual(["run"]);
        } finally {
          host.release();
          f.state.close();
        }
      });
    }
  }
}
