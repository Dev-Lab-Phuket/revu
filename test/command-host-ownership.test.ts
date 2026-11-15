import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { buildCommandHost as buildPollHost } from "../src/cli/command-host.ts";
import { ConfigSchema } from "../src/config.ts";
import { buildCommandHost as buildWebhookHost } from "../src/feedback/command-host.ts";
import type { Runner } from "../src/runner/runner.ts";
import { StateDb } from "../src/state/db.ts";
import { GhVcsProvider } from "../src/vcs/gh.ts";
import type { PrInfo, VcsProvider, VcsWriteOptions } from "../src/vcs/provider.ts";
import { EXECUTION_BOUNDARY_TABLE, executionBudgetRequired } from "../src/webhook/lifecycle.ts";

const start = Date.parse("2026-11-02T12:00:00.000Z");
const key = { repo: "owner/repo", pr: 1, comment_id: "42" };
const head = "a".repeat(40);
const pr: PrInfo = {
  repo: key.repo,
  number: key.pr,
  head_sha: head,
  base_sha: "b".repeat(40),
  head_ref: "feature",
  base_ref: "main",
  author: "member",
};
const intent = { profile: "standard", full: true, automatic: false } as const;
afterEach(() => setSystemTime());

for (const revokeAt of ["summary-lookup", "review-post", "comments-read"] as const) {
  test(`review provider fences every mutation after ownership loss at ${revokeAt}`, async () => {
    const provider = new GhVcsProvider("offline");
    let live = true;
    const writes: string[] = [];
    // Model transport dispatch: postReview passes the fence; the transport invokes it.
    // Delayed-auth coverage in webhook-vcs-dispatch keeps the real transport intact.
    const transport = spyOn(
      provider as never as { gh: (...args: unknown[]) => Promise<string> },
      "gh",
    ).mockImplementation(async (...args) => {
      const argv = args[0] as string[];
      const path = argv[1] ?? "";
      if (argv.includes("POST") || argv.includes("PATCH")) {
        const options = args[5] as VcsWriteOptions | undefined;
        expect(options?.beforeWrite).toBeFunction();
        options?.beforeWrite?.();
        writes.push(path);
        if (revokeAt === "review-post") live = false;
        return JSON.stringify({ id: 5 });
      }
      if (path.endsWith("/reviews/5/comments")) {
        if (revokeAt === "comments-read") live = false;
        return JSON.stringify([{ id: 6, body: `finding\n<!-- revu:${"f".repeat(40)} -->` }]);
      }
      if (revokeAt === "summary-lookup") live = false;
      return "[]";
    });
    try {
      await expect(
        provider.postReview(
          { repo: key.repo, number: key.pr },
          {
            commitId: head,
            event: "COMMENT",
            summaryMarkdown: "summary",
            comments: [
              { fingerprint: "f".repeat(40), path: "src/a.ts", line: 1, side: "RIGHT", body: "finding" },
            ],
            beforeWrite: () => {
              if (!live) throw new Error("ownership lost");
            },
          },
        ),
      ).rejects.toThrow("ownership lost");
      expect(writes).toEqual(
        revokeAt === "summary-lookup" ? [] : [`repos/${key.repo}/pulls/${key.pr}/reviews`],
      );
    } finally {
      transport.mockRestore();
    }
  });
}

for (const effect of ["runner", "review-post", "prompt-publication"] as const) {
  test(`${effect} boundary always fences ownership independently of dispatch`, () => {
    expect(EXECUTION_BOUNDARY_TABLE[effect].ownership).toBe("every-call");
    expect(EXECUTION_BOUNDARY_TABLE[effect].dispatch).toBe("once");
    expect(executionBudgetRequired(effect, false)).toBe(effect !== "prompt-publication");
    expect(executionBudgetRequired(effect, true)).toBe(effect === "runner");
  });
}

test("execution receipt renewal CAS requires both claim token and PR lease owner", async () => {
  const state = await StateDb.open(":memory:");
  try {
    expect(
      state.acquirePrReviewLease({
        repo: key.repo,
        pr: key.pr,
        owner: "A",
        staleBefore: "2000-01-01T00:00:00Z",
      }),
    ).toBe(true);
    expect(
      state.claimPrCommand({
        ...key,
        command: "review",
        actor: "member",
        target_head: head,
        body_digest: "d".repeat(64),
        claim_token: "claim-A",
        created_at: new Date().toISOString(),
      }),
    ).toBe(true);
    expect(state.renewPrCommand({ ...key, claim_token: "claim-A", review_owner: "A" })).toBe(true);
    const receipt = state.getPrCommand(key);
    expect(state.renewPrCommand({ ...key, claim_token: "claim-A", review_owner: "B" })).toBe(false);
    expect(state.renewPrCommand({ ...key, claim_token: "replacement", review_owner: "A" })).toBe(false);
    expect(state.getPrCommand(key)).toEqual(receipt);
  } finally {
    state.close();
  }
});

for (const budget of [undefined, 10]) {
  test(`budget=${budget} latches receipt ownership loss after dispatch`, async () => {
    const state = await StateDb.open(":memory:");
    const config = ConfigSchema.parse({ repos: [{ path: ".", post: true }] });
    config.poll.max_daily_cost_usd = budget;
    const repo = config.repos[0];
    if (!repo) throw new Error("missing repo");
    let calls = 0;
    const host = buildPollHost({
      config,
      repo,
      repoPath: ".",
      pr,
      state,
      provider: {} as VcsProvider,
      deps: {
        review: async (options) => {
          if (!options.wrapRunner) throw new Error("missing wrapper");
          const runner = options.wrapRunner(
            {
              name: "offline",
              check: async () => ({ ok: true, detail: "offline" }),
              run: async () => {
                calls++;
                return {
                  text: "[]",
                  tokens_est: 0,
                  steps: 0,
                  usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, turns: 0 },
                };
              },
            },
            head,
          );
          await runner.run({ agent: "reviewer", cwd: ".", prompt: "" });
          const renew = spyOn(state, "renewPrCommand").mockReturnValue(false);
          try {
            await expect(runner.run({ agent: "verifier", cwd: ".", prompt: "" })).rejects.toThrow(
              "command execution ownership lost",
            );
            renew.mockReturnValue(true);
            await expect(runner.run({ agent: "classifier", cwd: ".", prompt: "" })).rejects.toThrow(
              "command execution ownership lost",
            );
            expect(() => options.onBeforeReviewPost?.(head)).toThrow("command execution ownership lost");
            expect(host.reviewSignal.aborted).toBe(true);
          } finally {
            renew.mockRestore();
          }
          return { exitCode: 0, posted: false, findings: 0, inline: 0, overflow: 0 };
        },
      },
    });
    try {
      expect(await host.opts.acquireReviewLease()).toBe(true);
      expect(
        state.claimPrCommand({
          ...key,
          command: "review",
          actor: "member",
          target_head: head,
          body_digest: "d".repeat(64),
          claim_token: "claim-A",
          created_at: new Date().toISOString(),
        }),
      ).toBe(true);
      host.opts.onClaim?.("claim-A", key.comment_id);
      await host.opts.review(intent);
      expect(calls).toBe(1);
    } finally {
      host.release();
      state.close();
    }
  });
}

for (const lane of ["poll", "webhook"] as const) {
  for (const budget of [undefined, 10]) {
    for (const next of [
      "reviewer",
      "verifier",
      "gate",
      "fix-verifier",
      "classifier",
      "review-post",
    ] as const) {
      test(`${lane} budget=${budget} fences ${next} after a successful call and live lease takeover`, async () => {
        setSystemTime(new Date(start));
        const state = await StateDb.open(":memory:");
        const config = ConfigSchema.parse({ repos: [{ path: ".", post: true }] });
        config.poll.max_daily_cost_usd = budget;
        const repo = config.repos[0];
        if (!repo) throw new Error("missing repo");
        const effects: string[] = [];
        const runner: Runner = {
          name: "offline",
          check: async () => ({ ok: true, detail: "offline" }),
          run: async (options) => {
            effects.push(options.agent);
            return {
              text: "[]",
              tokens_est: 0,
              steps: 0,
              usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, turns: 0 },
            };
          },
        };
        const dispatch = spyOn(state, "markPrCommandDispatched");
        const commits = spyOn(state, "commitCommandSpend");
        const attempts = spyOn(state, "claimReviewAttempt");
        const buildHost = lane === "poll" ? buildPollHost : buildWebhookHost;
        const host = buildHost({
          config,
          repo,
          repoPath: ".",
          pr,
          state,
          provider: {} as VcsProvider,
          ...(lane === "webhook"
            ? {
                onDispatch: () => {
                  expect(
                    state.markPrCommandDispatched({
                      ...key,
                      claim_token: "claim-A",
                      now: new Date().toISOString(),
                      prepared_head: head,
                    }),
                  ).toBe(true);
                },
              }
            : {}),
          deps: {
            review: async (options) => {
              if (!options.wrapRunner) throw new Error("missing wrapper");
              const wrapped = options.wrapRunner(runner, head);
              await wrapped.run({ agent: "reviewer", prompt: "", cwd: "." });
              expect(effects).toEqual(["reviewer"]);
              expect(state.getPrCommand(key)?.dispatched_at).toBeTruthy();
              // Simulate suspension without allowing a heartbeat to run.
              setSystemTime(new Date(start + 600_100));
              expect(
                state.acquirePrReviewLease({
                  repo: key.repo,
                  pr: key.pr,
                  owner: "host-B",
                  staleBefore: new Date(start + 100).toISOString(),
                }),
              ).toBe(true);
              if (next === "review-post") {
                expect(() => options.onBeforeReviewPost?.(head)).toThrow("review lease lost");
              } else {
                await expect(wrapped.run({ agent: next, prompt: "", cwd: "." })).rejects.toThrow(
                  "review lease lost",
                );
              }
              expect(host.reviewSignal.aborted).toBe(true);
              // Restoring a successful database check must never revive this callback.
              state.releasePrReviewLease({ repo: key.repo, pr: key.pr, owner: "host-B" });
              const renew = spyOn(state, "renewPrReviewLease").mockReturnValue(true);
              try {
                await expect(wrapped.run({ agent: "reviewer", prompt: "", cwd: "." })).rejects.toThrow(
                  "review lease lost",
                );
                expect(() => options.onBeforeReviewPost?.(head)).toThrow("review lease lost");
                expect(await host.opts.acquireReviewLease()).toBe(false);
              } finally {
                renew.mockRestore();
              }
              return { exitCode: 0, posted: false, findings: 0, inline: 0, overflow: 0 };
            },
          },
        });
        try {
          expect(await host.opts.acquireReviewLease()).toBe(true);
          expect(
            state.claimPrCommand({
              ...key,
              command: "review",
              actor: "member",
              target_head: head,
              body_digest: "d".repeat(64),
              claim_token: "claim-A",
              created_at: new Date(start).toISOString(),
            }),
          ).toBe(true);
          host.opts.onClaim?.("claim-A", key.comment_id);
          await host.opts.review(intent);
          expect(effects).toEqual(["reviewer"]);
          expect(dispatch).toHaveBeenCalledTimes(1);
          expect(commits).toHaveBeenCalledTimes(1);
          expect(attempts).toHaveBeenCalledTimes(1);
        } finally {
          host.release();
          dispatch.mockRestore();
          commits.mockRestore();
          attempts.mockRestore();
          state.close();
        }
      });
    }
    test(`${lane} budget=${budget} persists dispatch once across every review stage and posts`, async () => {
      setSystemTime(new Date(start));
      const state = await StateDb.open(":memory:");
      const config = ConfigSchema.parse({ repos: [{ path: ".", post: true }] });
      config.poll.max_daily_cost_usd = budget;
      const repo = config.repos[0];
      if (!repo) throw new Error("missing repo");
      const dispatch = spyOn(state, "markPrCommandDispatched");
      const commits = spyOn(state, "commitCommandSpend");
      const attempts = spyOn(state, "claimReviewAttempt");
      let calls = 0;
      const runner: Runner = {
        name: "offline",
        check: async () => ({ ok: true, detail: "offline" }),
        run: async () => {
          calls++;
          return {
            text: "[]",
            tokens_est: 0,
            steps: 0,
            usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, turns: 0 },
          };
        },
      };
      const buildHost = lane === "poll" ? buildPollHost : buildWebhookHost;
      const host = buildHost({
        config,
        repo,
        repoPath: ".",
        pr,
        state,
        provider: {} as VcsProvider,
        ...(lane === "webhook"
          ? {
              onDispatch: () => {
                expect(
                  state.markPrCommandDispatched({
                    ...key,
                    claim_token: "claim-A",
                    now: new Date().toISOString(),
                    prepared_head: head,
                  }),
                ).toBe(true);
              },
            }
          : {}),
        deps: {
          review: async (options) => {
            if (!options.wrapRunner) throw new Error("missing wrapper");
            const wrapped = options.wrapRunner(runner, head);
            for (const agent of ["reviewer", "verifier", "gate", "fix-verifier", "classifier"])
              await wrapped.run({ agent, prompt: "", cwd: "." });
            options.onBeforeReviewPost?.(head);
            options.onBeforeReviewPost?.(head);
            return { exitCode: 0, posted: true, findings: 0, inline: 0, overflow: 0 };
          },
        },
      });
      try {
        expect(await host.opts.acquireReviewLease()).toBe(true);
        expect(
          state.claimPrCommand({
            ...key,
            command: "review",
            actor: "member",
            target_head: head,
            body_digest: "d".repeat(64),
            claim_token: "claim-A",
            created_at: new Date(start).toISOString(),
          }),
        ).toBe(true);
        host.opts.onClaim?.("claim-A", key.comment_id);
        await host.opts.review(intent);
        expect(calls).toBe(5);
        expect(dispatch).toHaveBeenCalledTimes(1);
        expect(commits).toHaveBeenCalledTimes(1);
        expect(attempts).toHaveBeenCalledTimes(1);
      } finally {
        host.release();
        dispatch.mockRestore();
        commits.mockRestore();
        attempts.mockRestore();
        state.close();
      }
    });
  }
}
