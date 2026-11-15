import { expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admittedRunner } from "../src/cli/admitted-runner.ts";
import { runPollOnce } from "../src/cli/poll.ts";
import { runPrReview } from "../src/cli/pr.ts";
import { ConfigSchema } from "../src/config.ts";
import type { GitNexusGraphBinding } from "../src/context/gitnexus-snapshot.ts";
import type { ContextProvider } from "../src/context/provider.ts";
import { buildCommandHost } from "../src/feedback/command-host.ts";
import { git } from "../src/input/git.ts";
import type { PreparedPrInput } from "../src/input/pr.ts";
import type { Runner } from "../src/runner/runner.ts";
import { StateDb } from "../src/state/db.ts";
import { GhVcsProvider } from "../src/vcs/gh.ts";
import type { VcsProvider, VcsWriteOptions } from "../src/vcs/provider.ts";
import { webhookClaimFence } from "../src/webhook/lifecycle.ts";

const context: ContextProvider = {
  name: "injected",
  toolHints: () => "",
  excerpt: async () => "",
  riskReport: async () => ({ status: "partial", summary: "fallback", entries: [] }),
  check: async () => ({ ok: true, detail: "ok" }),
};
const provider: VcsProvider = {
  name: "fake",
  prInfo: async () => {
    throw new Error("unexpected input preparation");
  },
  prDiff: async () => "",
  listOpenPrs: async () => [],
  checkoutWorktree: async () => {},
  postReview: async () => {
    throw new Error("must not post");
  },
  currentUser: async () => "test",
  listThreads: async () => ({ status: "ok", threads: [], notes: [] }),
  reply: async () => {},
  resolveThread: async () => {},
  checkRunAnnotations: async () => ({ status: "ok", annotations: [] }),
  downloadArtifact: async () => "missing",
  check: async () => ({ ok: true, detail: "ok" }),
};
const runner: Runner = {
  name: "fake",
  signature: async () => "a".repeat(64),
  run: async () => ({
    text: "[]",
    tokens_est: 0,
    steps: 1,
    usage: { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0, turns: 1 },
  }),
  check: async () => ({ ok: true, detail: "ok" }),
};
async function fixture() {
  const repo = await mkdtemp(join(tmpdir(), "revu-pr-snapshot-orchestration-"));
  await git(repo, ["init", "-b", "main"]);
  await git(repo, ["config", "user.email", "test@example.com"]);
  await git(repo, ["config", "user.name", "Test"]);
  await git(repo, ["remote", "add", "origin", "https://github.com/owner/repo.git"]);
  await Bun.write(join(repo, "a.ts"), "export const value = 1;\n");
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-m", "base"]);
  const base_sha = (await git(repo, ["rev-parse", "HEAD"])).trim();
  await Bun.write(join(repo, "a.ts"), "export const value = 2;\n");
  await git(repo, ["commit", "-am", "head"]);
  const head_sha = (await git(repo, ["rev-parse", "HEAD"])).trim();
  const order: string[] = [];
  const input: PreparedPrInput = {
    repo,
    cwd: repo,
    mode: "pr",
    pr: 1,
    base_sha,
    head_sha,
    target_base_sha: base_sha,
    changed_files: ["a.ts"],
    scope: "full",
    hunks: [
      {
        file: "a.ts",
        text: "@@ -1 +1 @@\n-export const value = 1;\n+export const value = 2;",
        new_start: 1,
        new_lines: 1,
        added_lines: [1],
      },
    ],
    full_added_lines: new Map([["a.ts", [1]]]),
    cleanup: async () => {
      order.push("input");
    },
  };
  const state = await StateDb.open(":memory:");
  const config = ConfigSchema.parse({
    context: { provider: "gitnexus" },
    hindsight: { enabled: false },
    review: { gate: "off", reviewers: ["correctness"], samples: 1, max_planned_runs: 1 },
    review_explicit_overrides: ["reviewers", "samples"],
  });
  return {
    repo,
    input,
    order,
    state,
    config,
    async close() {
      state.close();
      await rm(repo, { recursive: true, force: true });
    },
  };
}

for (const lane of ["poll", "webhook"] as const)
  for (const preparation of ["lookup-failure", "duplicate-summary", "post"] as const)
    test(`${lane} model-free review keeps spend provisional through ${preparation} preparation`, async () => {
      const f = await fixture();
      const at = new Date().toISOString();
      f.config.context.provider = "git";
      f.config.review.max_planned_runs = 10;
      f.config.profiles = ConfigSchema.parse({ profiles: { standard: { verify: false } } }).profiles;
      f.config.repos = ConfigSchema.parse({ repos: [{ path: f.repo, post: true }] }).repos;
      const repo = f.config.repos[0];
      if (!repo) throw new Error("missing repo");
      const pr = {
        repo: "owner/repo",
        number: 1,
        author: "human",
        state: "OPEN" as const,
        base_sha: f.input.base_sha,
        head_sha: f.input.head_sha,
        base_ref: "main",
        head_ref: "feature",
      };
      const claim = {
        repo: pr.repo,
        pr: 1,
        comment_id: "123",
        command: "review" as const,
        actor: "human",
        target_head: pr.head_sha,
        body_digest: "c".repeat(64),
        created_at: at,
        claim_token: "winner-token",
      };
      const queue = (id: string, commentId: string) => {
        f.state.admitWebhookDelivery(
          { ...claim, comment_id: commentId, delivery_id: id, event: "issue_comment", received_at: at },
          { status: "pending_ack" },
        );
        expect(
          f.state.claimWebhookDelivery({ delivery_id: id, lane: "ack", owner: "worker", now: at }),
        ).not.toBeNull();
        expect(
          f.state.transitionWebhookDelivery({
            ...webhookClaimFence(f.state.getWebhookDelivery(id)),
            delivery_id: id,
            owner: "worker",
            status: "queued",
            now: at,
          }),
        ).toBe(true);
      };
      const gh = new GhVcsProvider();
      let mutations = 0;
      let runnerCalls = 0;
      let host: ReturnType<typeof buildCommandHost> | undefined;
      const commitSpend = spyOn(f.state, "commitCommandSpend");
      try {
        f.state.acquireServiceLease({ name: "webhook-worker", owner: "worker", now: at });
        if (lane === "webhook") {
          queue("winner", "123");
          expect(
            f.state.claimWebhookDelivery({
              delivery_id: "winner",
              lane: "execution",
              owner: "worker",
              now: at,
            }),
          ).not.toBeNull();
          expect(
            f.state.claimWebhookPrCommand({
              ...claim,
              ...webhookClaimFence(f.state.getWebhookDelivery("winner")),
              delivery_id: "winner",
              owner: "worker",
            }),
          ).toBe(true);
        } else expect(f.state.claimPrCommand(claim)).toBe(true);
        queue("waiting", "124");
        expect(f.state.firstWebhookSpend(claim)?.comment_id).toBe("123");
        const priorHead = "d".repeat(40);
        f.state.claimReviewAttempt({ repo: pr.repo, number: 1, head_sha: priorHead, exclusive: false });
        const undispatched = () => {
          expect(f.state.getPrCommand(claim)?.dispatched_at).toBeNull();
          if (lane === "webhook") expect(f.state.getWebhookDelivery("winner")?.dispatched_at).toBeNull();
          expect(commitSpend).not.toHaveBeenCalled();
          expect(f.state.getPrState(pr.repo, 1)?.last_attempted_sha).toBe(priorHead);
        };
        // Keep GhVcsProvider's real preparation and mutation selection; fake only transport.
        (gh as unknown as { gh: (...args: unknown[]) => Promise<string> }).gh = async (...args) => {
          const options = args[5] as VcsWriteOptions | undefined;
          if (!options) {
            await Promise.resolve(); // Crash/read failure here must not count as dispatch.
            undispatched();
            if (preparation === "lookup-failure") throw new Error("summary lookup unavailable");
            if (preparation === "duplicate-summary")
              return JSON.stringify([
                [
                  { id: 1, body: "<!-- revu:summary -->" },
                  { id: 2, body: "<!-- revu:summary -->" },
                ],
              ]);
            return "[[]]";
          }
          undispatched();
          options.beforeWrite?.();
          expect(f.state.getPrCommand(claim)?.dispatched_at).toBe(at);
          expect(commitSpend).toHaveBeenCalledTimes(1);
          expect(f.state.getPrState(pr.repo, 1)?.last_attempted_sha).toBe(pr.head_sha);
          mutations++;
          return JSON.stringify({ id: 42 });
        };
        host = buildCommandHost({
          config: f.config,
          repo,
          repoPath: f.repo,
          state: f.state,
          pr,
          provider: { ...provider, prInfo: async () => pr, postReview: gh.postReview.bind(gh) },
          ...(lane === "webhook"
            ? {
                onDispatch: (_effect, head) => {
                  if (
                    !f.state.markWebhookDispatched({
                      ...webhookClaimFence(f.state.getWebhookDelivery("winner")),
                      delivery_id: "winner",
                      owner: "worker",
                      now: at,
                      ...(head ? { prepared_head: head } : {}),
                    })
                  )
                    throw new Error("dispatch rejected");
                },
              }
            : {}),
          deps: {
            now: () => at,
            runner: {
              ...runner,
              run: async () => {
                runnerCalls++;
                throw new Error("unexpected model");
              },
            },
            review: (options) =>
              runPrReview({
                ...options,
                context,
                noCache: true,
                preparedInput: { ...f.input, hunks: [], full_added_lines: new Map() },
              }),
          },
        });
        expect(host.opts.acquireReviewLease()).toBe(true);
        host.opts.onClaim?.(claim.claim_token, claim.comment_id);
        if (preparation === "post")
          await host.opts.review({ profile: "standard", full: true, automatic: false });
        else {
          await expect(
            host.opts.review({ profile: "standard", full: true, automatic: false }),
          ).rejects.toThrow(
            preparation === "lookup-failure"
              ? "summary lookup unavailable"
              : "multiple revu summary comments found",
          );
          undispatched();
        }
        expect(runnerCalls).toBe(0);
        expect(mutations).toBe(preparation === "post" ? 1 : 0);
        expect(
          f.state.finishPrCommand({
            ...claim,
            status: preparation === "post" ? "completed" : "failed",
            reply: "finished",
          }),
        ).toBe(true);
        expect(f.state.commandSpendBlocker({ ...claim, comment_id: "124" })).toBe(
          preparation === "post" ? "123" : null,
        );
        if (preparation !== "post") {
          expect(f.state.firstWebhookSpend(claim)?.comment_id).toBe("124");
          expect(f.state.claimPrCommand({ ...claim, comment_id: "124", claim_token: "waiting-token" })).toBe(
            true,
          );
          expect(
            f.state.markPrCommandDispatched({
              ...claim,
              comment_id: "124",
              claim_token: "waiting-token",
              prepared_head: pr.head_sha,
              now: at,
            }),
          ).toBe(true);
        }
      } finally {
        commitSpend.mockRestore();
        host?.release();
        await f.close();
      }
    });

test.each([
  ["poll", "runner", true],
  ["poll", "runner", false],
  ["webhook", "runner", true],
  ["poll", "review-post", true],
  ["webhook", "review-post", true],
] as const)("dispatch records prepared head (%s, %s, moved=%s)", async (lane, effect, moved) => {
  const f = await fixture();
  f.config.context.provider = "git";
  f.config.review.max_planned_runs = 10;
  f.config.profiles = ConfigSchema.parse({ profiles: { standard: { verify: false } } }).profiles;
  f.config.repos = ConfigSchema.parse({ repos: [{ path: f.repo, post: true, poll: true }] }).repos;
  const repo = f.config.repos[0];
  if (!repo) throw new Error("missing repo");
  const snapshot = {
    repo: "owner/repo",
    number: 1,
    author: "human",
    state: "OPEN" as const,
    base_sha: f.input.base_sha,
    head_sha: moved ? f.input.base_sha : f.input.head_sha,
    base_ref: "main",
    head_ref: "feature",
  };
  const prepared = { ...snapshot, head_sha: f.input.head_sha };
  const key = { repo: snapshot.repo, pr: 1, comment_id: "123" };
  const at = new Date().toISOString();
  let calls = 0;
  let posts = 0;
  const offline: VcsProvider = {
    ...provider,
    prInfo: async () => prepared,
    listOpenPrs: async () => [prepared],
    checkoutWorktree: async (_info, cwd) => {
      await git(f.repo, ["worktree", "add", "--detach", cwd, prepared.head_sha]);
    },
    postReview: async (_ref, review) => {
      review.beforeWrite?.();
      expect(review.commitId).toBe(prepared.head_sha);
      expect(f.state.getPrState(snapshot.repo, 1)?.last_attempted_sha).toBe(prepared.head_sha);
      posts++;
      return { summaryId: "summary", commentIds: {} };
    },
  };
  const host = buildCommandHost({
    config: f.config,
    repo,
    repoPath: f.repo,
    state: f.state,
    provider: offline,
    pr: snapshot,
    ...(lane === "webhook"
      ? {
          onDispatch: (_effect, preparedHead) => {
            if (
              !f.state.markWebhookDispatched({
                ...fence,
                delivery_id: "d",
                owner: "worker",
                now: at,
                ...(preparedHead ? { prepared_head: preparedHead } : {}),
              })
            )
              throw new Error("dispatch rejected");
          },
        }
      : {}),
    deps: {
      now: () => at,
      runner: {
        ...runner,
        run: async () => {
          calls++;
          expect(f.state.getPrState(snapshot.repo, 1)?.last_attempted_sha).toBe(prepared.head_sha);
          throw new Error("review failed after spend");
        },
      },
      review: (options) =>
        runPrReview({
          ...options,
          context,
          noCache: true,
          ...(effect === "review-post"
            ? { preparedInput: { ...f.input, hunks: [], full_added_lines: new Map() } }
            : {}),
          dryRun: effect === "runner",
        }),
    },
  });
  const claim = {
    ...key,
    command: "review" as const,
    actor: "human",
    target_head: snapshot.head_sha,
    body_digest: "c".repeat(64),
    created_at: at,
    claim_token: "prepared-head-token",
  };
  let fence: ReturnType<typeof webhookClaimFence> = { claim_generation: 0, claim_lane: "execution" };
  try {
    if (lane === "webhook") {
      f.state.acquireServiceLease({ name: "webhook-worker", owner: "worker", now: at });
      f.state.admitWebhookDelivery(
        { ...claim, delivery_id: "d", event: "issue_comment", received_at: at },
        { status: "pending_ack" },
      );
      expect(
        f.state.claimWebhookDelivery({ delivery_id: "d", lane: "ack", owner: "worker", now: at }),
      ).not.toBeNull();
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(f.state.getWebhookDelivery("d")),
        delivery_id: "d",
        owner: "worker",
        status: "queued",
        now: at,
      });
      expect(
        f.state.claimWebhookDelivery({ delivery_id: "d", lane: "execution", owner: "worker", now: at }),
      ).not.toBeNull();
      fence = webhookClaimFence(f.state.getWebhookDelivery("d"));
      expect(f.state.claimWebhookPrCommand({ ...claim, ...fence, delivery_id: "d", owner: "worker" })).toBe(
        true,
      );
    } else expect(f.state.claimPrCommand(claim)).toBe(true);
    expect(host.opts.acquireReviewLease()).toBe(true);
    host.opts.onClaim?.(claim.claim_token, key.comment_id);
    const review = host.opts.review({ profile: "standard", full: true, automatic: false });
    if (effect === "runner") await expect(review).rejects.toThrow("command review failed");
    else await review;
    expect(calls).toBe(effect === "runner" ? 1 : 0);
    expect(posts).toBe(effect === "review-post" ? 1 : 0);
    expect(f.state.getPrState(snapshot.repo, 1)?.last_attempted_sha).toBe(prepared.head_sha);
    expect(f.state.getPrCommand(key)?.dispatched_at).toBe(at);
    expect(
      f.state.finishPrCommand({
        ...claim,
        status: effect === "runner" ? "failed" : "completed",
        reply: "finished",
      }),
    ).toBe(true);
    host.release();
    let automatic = 0;
    await runPollOnce(f.config, {
      state: f.state,
      provider: offline,
      feedback: async () => ({ exitCode: 0 }),
      review: async () => {
        automatic++;
        return { exitCode: 0, posted: false, findings: 0, inline: 0, overflow: 0 };
      },
    });
    expect(automatic).toBe(0);
  } finally {
    host.release();
    await f.close();
  }
});

const dispatchAdmissionBookkeepingModes = [
  "deadline",
  "lease",
  "success",
  "post-rejected",
  "post-success",
  "post-budget-exhausted",
  "post-budget-incomplete",
] as const;
test.each(dispatchAdmissionBookkeepingModes)(
  "dispatch admission precedes attempt bookkeeping (%s)",
  async (mode) => {
    const f = await fixture();
    f.config.context.provider = "git";
    f.config.review.max_planned_runs = 10;
    f.config.profiles = ConfigSchema.parse({ profiles: { standard: { verify: false } } }).profiles;
    f.config.poll.max_daily_cost_usd = 10;
    f.config.prices = ConfigSchema.parse({
      prices: Object.fromEntries(
        Object.values(f.config.models).map((model) => [model, { input: 0, output: 0 }]),
      ),
    }).prices;
    f.config.repos = ConfigSchema.parse({ repos: [{ path: f.repo, post: true, poll: true }] }).repos;
    const repo = f.config.repos[0];
    if (!repo) throw new Error("missing repo");
    const pr = {
      repo: "owner/repo",
      number: 1,
      author: "human",
      state: "OPEN" as const,
      base_sha: f.input.base_sha,
      head_sha: f.input.head_sha,
      base_ref: "main",
      head_ref: "feature",
    };
    const key = { repo: pr.repo, pr: 1, comment_id: "123" };
    const at = new Date().toISOString();
    const claim = {
      ...key,
      command: "review",
      actor: "human",
      target_head: pr.head_sha,
      body_digest: "c".repeat(64),
      created_at: at,
      claim_token: "dispatch-test",
    };
    expect(f.state.claimPrCommand(claim)).toBe(true);
    let dispatchAt = at;
    let calls = 0;
    let runId: string | undefined;
    const attempt = spyOn(f.state, "claimReviewAttempt");
    const renew = spyOn(f.state, "renewPrReviewLease");
    let posts = 0;
    const offline = {
      ...provider,
      prInfo: async () => pr,
      listOpenPrs: async () => [pr],
      postReview: async (
        _ref: Parameters<VcsProvider["postReview"]>[0],
        options: Parameters<VcsProvider["postReview"]>[1],
      ) => {
        options.beforeWrite?.();
        expect(f.state.getPrCommand(key)?.dispatched_at).toBe(at);
        expect(f.state.getPrState(pr.repo, 1)?.last_attempted_sha).toBe(pr.head_sha);
        posts++;
        return { summaryId: "summary", commentIds: {} };
      },
    };
    const host = buildCommandHost({
      config: f.config,
      repo,
      repoPath: f.repo,
      state: f.state,
      provider: offline,
      pr,
      now: () => Date.parse(dispatchAt),
      onDispatch: (_effect, preparedHead) => {
        if (
          !f.state.markPrCommandDispatched({
            ...(preparedHead ? { prepared_head: preparedHead } : {}),
            ...claim,
            now: dispatchAt,
          })
        )
          throw new Error("dispatch rejected");
      },
      deps: {
        now: () => dispatchAt,
        runner: {
          ...runner,
          run: async (options) => {
            expect(f.state.getPrCommand(key)?.dispatched_at).toBe(at);
            expect(f.state.getPrState(pr.repo, 1)?.last_attempted_sha).toBe(pr.head_sha);
            calls++;
            return {
              ...(await runner.run(options)),
              usageComplete: true,
              text: `<!-- lenses -->
contracts: checked, none
lifecycle: checked, none
error flow: checked, none
placeholders/drift: checked, none
persistence: checked, none
concurrency/ordering: checked, none
inputs and boundaries: checked, none
<!-- /lenses -->
[]`,
            };
          },
        },
        review: async (options) => {
          runId = options.runId;
          // Preparation is model-free; the deadline/lease can change before first effect.
          if (mode === "deadline" || mode === "post-rejected")
            dispatchAt = new Date(Date.parse(at) + 24 * 60 * 60_000).toISOString();
          if (mode === "lease") renew.mockReturnValue(false);
          if (mode.startsWith("post-budget-")) {
            f.state.startRun({ id: "other-run", repo: pr.repo, mode: "pr", started_at: at });
            if (mode === "post-budget-exhausted")
              f.state.finishRun("other-run", { cost_usd: 10, cost_complete: true });
          }
          return runPrReview({
            ...options,
            context,
            preparedInput: mode.startsWith("post-")
              ? { ...f.input, hunks: [], full_added_lines: new Map() }
              : f.input,
            noCache: true,
            dryRun: !mode.startsWith("post-"),
          });
        },
      },
    });
    try {
      expect(host.opts.acquireReviewLease()).toBe(true);
      host.opts.onClaim?.(claim.claim_token, key.comment_id);
      const review = host.opts.review({ profile: "standard", full: true, automatic: false });
      if (mode === "success" || mode === "post-success") {
        await review;
        if (mode === "success") expect(calls).toBeGreaterThan(0);
        else {
          expect(calls).toBe(0);
          expect(posts).toBe(1);
        }
        expect(attempt).toHaveBeenCalledTimes(1);
      } else {
        await expect(review).rejects.toThrow(
          mode === "lease"
            ? "review lease lost"
            : mode.startsWith("post-budget-")
              ? "Daily dollar budget"
              : mode === "deadline"
                ? "command review failed"
                : "Could not start within 24h",
        );
        expect(calls).toBe(0);
        expect(attempt).not.toHaveBeenCalled();
        expect(f.state.getPrState(pr.repo, 1)?.last_attempted_sha ?? null).toBeNull();
        expect(f.state.getPrCommand(key)?.dispatched_at).toBeNull();
        expect(f.state.getRun(runId ?? "missing")).toMatchObject({
          cost_usd: 0,
          cost_complete: 1,
          tokens_input: 0,
          tokens_output: 0,
        });
        expect(f.state.dailyRunCostAccounting({ repo: pr.repo, now: at })).toEqual({
          cost_usd: mode === "post-budget-exhausted" ? 10 : 0,
          cost_complete: mode !== "post-budget-incomplete",
        });
        expect(posts).toBe(0);
        // Clear only the deliberately competing ledger so the existing next-poll
        // assertion also proves that rejected publication left no poisoned run.
        if (mode.startsWith("post-budget-"))
          f.state.finishRun("other-run", { cost_usd: 0, cost_complete: true });
        host.release();
        renew.mockRestore();
        let automatic = 0;
        await runPollOnce(f.config, {
          state: f.state,
          provider: offline,
          feedback: async () => ({ exitCode: 0 }),
          review: async () => {
            automatic++;
            return { exitCode: 0, posted: false, findings: 0, inline: 0, overflow: 0 };
          },
        });
        expect(automatic).toBe(1);
      }
    } finally {
      host.release();
      attempt.mockRestore();
      renew.mockRestore();
      await f.close();
    }
  },
);

test.each([false, true])(
  "command host preserves signature-only runner cache persistence and reuse (daily guard: %s)",
  async (dailyGuard) => {
    const f = await fixture();
    f.config.context.provider = "git";
    f.config.review.max_planned_runs = 10;
    f.config.prices = ConfigSchema.parse({
      prices: Object.fromEntries(
        Object.values(f.config.models).map((model) => [model, { input: 0, output: 0 }]),
      ),
    }).prices;
    if (dailyGuard) f.config.poll.max_daily_cost_usd = 10;
    const repo = ConfigSchema.parse({ repos: [{ path: f.repo, post: true }] }).repos[0];
    if (!repo) throw new Error("missing repo");
    let calls = 0;
    const signatureOnly: Runner = {
      ...runner,
      async signature(model, agent) {
        expect(this).toBe(signatureOnly);
        expect(model).toBeTruthy();
        expect(agent).toBeTruthy();
        return "a".repeat(64);
      },
      async run(options) {
        calls++;
        const result = await runner.run(options);
        return {
          ...result,
          usageComplete: true,
          text: `<!-- lenses -->
contracts: checked, none
lifecycle: checked, none
error flow: checked, none
placeholders/drift: checked, none
persistence: checked, none
concurrency/ordering: checked, none
inputs and boundaries: checked, none
<!-- /lenses -->
[]`,
        };
      },
    };
    const host = buildCommandHost({
      config: f.config,
      repo,
      repoPath: f.repo,
      state: f.state,
      provider,
      pr: {
        repo: "owner/repo",
        number: 1,
        head_sha: f.input.head_sha,
        base_sha: f.input.base_sha,
        author: "human",
        base_ref: "main",
        head_ref: "feature",
      },
      deps: { runner: signatureOnly },
    });
    const persist = spyOn(f.state, "putVerifiedChunkResult");
    try {
      expect(await host.opts.acquireReviewLease()).toBe(true);
      const review = async () => {
        const events: string[] = [];
        const runId = randomUUID();
        const result = await runPrReview({
          runId,
          number: 1,
          repo: f.repo,
          config: f.config,
          state: f.state,
          provider,
          context,
          runner: signatureOnly,
          wrapRunner: (base) => host.decorateRunner(base, runId),
          preparedInput: f.input,
          dryRun: true,
          outputFormat: "stream-json",
          stdout: (line) => events.push(line),
        });
        expect({ exitCode: result.exitCode, events: events.join("\n") }).toMatchObject({ exitCode: 0 });
        return events.join("\n");
      };
      expect(signatureOnly.executionSignature).toBeUndefined();
      const first = await review();
      expect(first).not.toContain("backend signature invalid");
      expect(persist).toHaveBeenCalledTimes(1);
      expect(calls).toBeGreaterThan(0);
      expect(host.decorateRunner(signatureOnly).executionSignature).toBeUndefined();
      const firstCalls = calls;
      const second = await review();
      expect(second).toContain('"chunks_reused":1');
      expect(second).toContain('"reused":true');
      expect(calls).toBe(firstCalls);
      expect(persist).toHaveBeenCalledTimes(1);
    } finally {
      persist.mockRestore();
      host.release();
      await f.close();
    }
  },
);

test.each(["context", "runner", "both"])(
  "snapshot isolation rejects injected %s before preparation",
  async (kind) => {
    const f = await fixture();
    let preparations = 0;
    let decorations = 0;
    let methods = 0;
    try {
      await expect(
        runPrReview({
          number: 1,
          repo: f.repo,
          config: f.config,
          state: f.state,
          provider,
          preparedInput: f.input,
          dryRun: true,
          wrapRunner: (base) => {
            decorations++;
            return base;
          },
          ...(kind !== "runner"
            ? {
                context: {
                  ...context,
                  riskReport: async () => {
                    methods++;
                    throw new Error("unexpected context");
                  },
                },
              }
            : {}),
          ...(kind !== "context"
            ? {
                runner: {
                  ...runner,
                  run: async (options) => {
                    methods++;
                    return runner.run(options);
                  },
                },
              }
            : {}),
          prepareSnapshot: async () => {
            preparations++;
            return { status: "not-applicable", reason: "must not bypass" };
          },
        }),
      ).rejects.toThrow("does not support injected context or runner overrides");
      expect(preparations).toBe(0);
      expect(methods).toBe(0);
      expect(decorations).toBe(0);
      expect(f.order).toEqual(["input"]);
    } finally {
      await f.close();
    }
  },
);

test.each(["empty", "trivial", "guard", "git"])(
  "host overrides remain supported outside isolation: %s",
  async (kind) => {
    const f = await fixture();
    let preparations = 0;
    try {
      if (kind === "git") f.config.context.provider = "git";
      let input = f.input;
      if (kind === "empty") input = { ...input, scope: "incremental", hunks: [] };
      if (kind === "trivial") {
        await git(f.repo, ["reset", "--hard", input.base_sha]);
        await Bun.write(join(f.repo, "a.ts"), "export const value  =  1;\n");
        await git(f.repo, ["commit", "-am", "whitespace"]);
        input = { ...input, head_sha: (await git(f.repo, ["rev-parse", "HEAD"])).trim() };
      }
      const result = await runPrReview({
        number: 1,
        repo: f.repo,
        config: f.config,
        state: f.state,
        provider,
        context,
        runner,
        preparedInput: input,
        dryRun: true,
        ...(kind === "guard" ? { fresh: true } : {}),
        prepareSnapshot: async () => {
          preparations++;
          return { status: "not-applicable", reason: "test" };
        },
      });
      expect(result.exitCode).toBe(kind === "guard" || kind === "git" ? 2 : 0);
      expect(preparations).toBe(0);
      expect(f.order).toEqual(["input"]);
    } finally {
      await f.close();
    }
  },
);

test.each(["whitespace", "dependency"] as const)(
  "model-free %s review fences POST before remote acceptance",
  async (kind) => {
    const f = await fixture();
    const effects: string[] = [];
    try {
      await git(f.repo, ["reset", "--hard", f.input.base_sha]);
      const file = kind === "dependency" ? "package.json" : "a.ts";
      const before =
        kind === "dependency"
          ? '{\n  "dependencies": {\n    "x": "1.0.0"\n  }\n}\n'
          : "export const value = 1;\n";
      const after =
        kind === "dependency"
          ? '{\n  "dependencies": {\n    "x": "1.0.1"\n  }\n}\n'
          : "export const value  =  1;\n";
      await Bun.write(join(f.repo, file), before);
      await git(f.repo, ["add", "."]);
      if (kind === "dependency") await git(f.repo, ["commit", "-m", "dependency base"]);
      const base_sha = (await git(f.repo, ["rev-parse", "HEAD"])).trim();
      await Bun.write(join(f.repo, file), after);
      await git(f.repo, ["commit", "-am", "trivial change"]);
      const head_sha = (await git(f.repo, ["rev-parse", "HEAD"])).trim();
      const input = {
        ...f.input,
        base_sha,
        target_base_sha: base_sha,
        head_sha,
        changed_files: kind === "dependency" ? [file, "package-lock.json"] : [file],
        hunks: [
          {
            file,
            text:
              kind === "dependency"
                ? '@@ -3 +3 @@\n-    "x": "1.0.0"\n+    "x": "1.0.1"'
                : `@@ -1 +1 @@\n-${before.trim()}\n+${after.trim()}`,
            new_start: 1,
            new_lines: 1,
            added_lines: [1],
          },
        ],
        full_added_lines: new Map([[file, [1]]]),
      };
      const result = await runPrReview({
        number: 1,
        repo: f.repo,
        config: f.config,
        state: f.state,
        preparedInput: input,
        context,
        runner: {
          ...runner,
          run: async () => {
            throw new Error("unexpected model");
          },
        },
        provider: {
          ...provider,
          prInfo: async () => ({
            repo: "owner/repo",
            number: 1,
            author: "test",
            base_sha,
            head_sha,
            base_ref: "main",
            head_ref: "feature",
          }),
          postReview: async (_ref, options) => {
            // The trivial fast path must also finish read-only preparation before X.
            expect(effects).toEqual([]);
            await Promise.resolve();
            effects.push("prepare");
            options.beforeWrite?.();
            effects.push("post");
            return { summaryId: "summary", commentIds: {} };
          },
        },
        post: true,
        onBeforeReviewPost: () => {
          effects.push("dispatch");
        },
      });
      expect(result.exitCode).toBe(0);
      expect(result.posted).toBe(true);
      expect(effects).toEqual(["prepare", "dispatch", "post"]);
    } finally {
      await f.close();
    }
  },
);

test.each(["post", "deadline", "crash"] as const)(
  "model-free fix-check replies cross dispatch after preparation (%s)",
  async (mode) => {
    const f = await fixture();
    const effects: string[] = [];
    try {
      f.config.context.provider = "git";
      f.config.review.max_planned_runs = 10;
      const oldSha = f.input.head_sha;
      await git(f.repo, ["rm", "a.ts"]);
      await git(f.repo, ["commit", "-m", "delete"]);
      const headSha = (await git(f.repo, ["rev-parse", "HEAD"])).trim();
      const fingerprint = "a".repeat(40);
      f.state.startRun({ id: "prior", repo: "owner/repo", pr: 1, mode: "pr" });
      f.state.recordSuccessfulPost({
        repo: "owner/repo",
        pr: 1,
        head_sha: oldSha,
        summary_comment_id: "summary",
        run_id: "prior",
        findings: [
          {
            finding: {
              id: fingerprint,
              fingerprint,
              source: "correctness",
              kind: "bug",
              severity: "high",
              file: "a.ts",
              line: 1,
              title: "x",
              body: "x",
              confidence: 1,
              verdict: "real",
            },
            comment_id: "1",
            thread_id: "thread",
          },
        ],
      });
      const key = { repo: "owner/repo", pr: 1, comment_id: "123" };
      const at = new Date().toISOString();
      f.state.acquireServiceLease({ name: "webhook-worker", owner: "worker", now: at });
      f.state.admitWebhookDelivery(
        {
          ...key,
          delivery_id: "d",
          event: "issue_comment",
          actor: "test",
          command: "review",
          body_digest: "c".repeat(64),
          created_at: at,
          received_at: at,
        },
        { status: "pending_ack" },
      );
      f.state.claimWebhookDelivery({ delivery_id: "d", lane: "ack", owner: "worker", now: at });
      const fence = () => {
        const d = f.state.getWebhookDelivery("d");
        if (!d) throw new Error("missing delivery");
        return { claim_generation: d.claim_generation, claim_lane: d.claim_lane };
      };
      f.state.transitionWebhookDelivery({
        ...fence(),
        delivery_id: "d",
        owner: "worker",
        status: "queued",
        now: at,
      });
      f.state.claimWebhookDelivery({ delivery_id: "d", lane: "execution", owner: "worker", now: at });
      expect(
        f.state.claimWebhookPrCommand({
          ...fence(),
          ...key,
          delivery_id: "d",
          owner: "worker",
          command: "review",
          actor: "test",
          target_head: headSha,
          body_digest: "c".repeat(64),
          created_at: at,
          claim_token: "token",
        }),
      ).toBe(true);
      const dispatchAt = mode === "deadline" ? new Date(Date.parse(at) + 24 * 60 * 60_000).toISOString() : at;
      const thread = { id: "thread", fingerprint, file: "a.ts", line: 1, resolved: false, comments: [] };
      let rejected: unknown;
      const result = await runPrReview({
        number: 1,
        repo: f.repo,
        config: f.config,
        state: f.state,
        context,
        preparedInput: { ...f.input, head_sha: headSha, hunks: [], full_added_lines: new Map() },
        runner: {
          ...runner,
          run: async () => {
            effects.push("runner");
            throw new Error("unexpected model");
          },
        },
        provider: {
          ...provider,
          prInfo: async () => ({
            repo: "owner/repo",
            number: 1,
            author: "test",
            base_sha: f.input.base_sha,
            head_sha: headSha,
            base_ref: "main",
            head_ref: "feature",
          }),
          listThreads: async () => ({ status: "ok", threads: [thread], notes: [] }),
          reply: async (_ref, _threadId, _body, options) => {
            options?.beforeWrite?.();
            effects.push("reply");
            expect(f.state.getPrCommand(key)?.dispatched_at).toBe(at);
            expect(f.state.getWebhookDelivery("d")?.dispatched_at).toBe(at);
            if (mode === "crash") {
              f.state.settleWebhookCallback({ ...fence(), delivery_id: "d", owner: "worker", now: at });
              throw new Error("crash after reply POST");
            }
          },
          resolveThread: async (_ref, _threadId, options) => {
            options?.beforeWrite?.();
            effects.push("resolve");
          },
          postReview: async (_ref, options) => {
            options.beforeWrite?.();
            effects.push("post");
            return { summaryId: "summary", commentIds: {} };
          },
        },
        post: true,
        onBeforeReviewPost: () => {
          effects.push("dispatch");
          if (
            !f.state.getWebhookDelivery("d")?.dispatched_at &&
            !f.state.markWebhookDispatched({
              prepared_head: "a".repeat(40),
              ...fence(),
              delivery_id: "d",
              owner: "worker",
              now: dispatchAt,
              effect: "review-post",
            })
          )
            throw new Error("dispatch rejected");
        },
      }).catch((error) => {
        rejected = error;
        return undefined;
      });
      expect(effects).not.toContain("runner");
      if (mode === "deadline") {
        expect(effects).toEqual(["dispatch"]);
        expect(String(rejected)).toContain("Could not start within 24h");
        expect(f.state.getPrCommand(key)?.dispatched_at).toBeNull();
      } else if (mode === "crash") {
        expect(effects.slice(0, 2)).toEqual(["dispatch", "reply"]);
        expect(f.state.getPrCommand(key)?.status).toBe("failed");
        expect(f.state.getPrCommand(key)?.dispatched_at).toBe(at);
        expect(f.state.getWebhookDelivery("d")?.retry_phase).toBe("cleanup");
      } else {
        expect(rejected).toBeUndefined();
        expect(effects.slice(0, 3)).toEqual(["dispatch", "reply", "dispatch"]);
        expect(effects).toContain("resolve");
        expect(result?.exitCode).toBe(0);
      }
    } finally {
      await f.close();
    }
  },
);

test.each([false, true])(
  "production-path risk abort disposes graph before input (%s)",
  async (disposeThrows) => {
    const f = await fixture();
    const controller = new AbortController();
    const abort = new DOMException("Risk aborted", "AbortError");
    let received: AbortSignal | undefined;
    const binding: GitNexusGraphBinding = {
      identity: {
        version: 1,
        sourceRepo: f.repo,
        headSha: f.input.head_sha,
        treeOid: "a".repeat(40),
        analyzerIdentity: "test",
      },
      cacheIdentity: "test",
      coverage: [{ file: "a.ts", applicability: "source", eligibility: "eligible" }],
      ingestion: { status: "known", files: ["a.ts"] },
      isUsable: () => true,
      withSession: async (_work, options) => {
        received = options.signal;
        f.order.push("risk");
        controller.abort(abort);
        throw abort;
      },
      dispose: async () => {
        f.order.push("graph");
        if (disposeThrows) throw new Error("dispose failed");
        return ["retained"];
      },
    };
    try {
      let caught: unknown;
      try {
        await runPrReview({
          number: 1,
          repo: f.repo,
          config: f.config,
          state: f.state,
          provider,
          preparedInput: f.input,
          signal: controller.signal,
          dryRun: true,
          prepareSnapshot: async () => ({ status: "ready", binding }),
          stderr: (line) => {
            if (line.includes("snapshot retained") || line.includes("snapshot cleanup"))
              throw new Error("diagnostic failed");
          },
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(abort);
      expect(received).toBe(controller.signal);
      expect(f.order).toEqual(["risk", "graph", "input"]);
      expect(f.state.listRuns()[0]?.status).toBe("aborted");
    } finally {
      await f.close();
    }
  },
);

test.each([false, true])(
  "preparation cleanup warning preserves abort with throwing sink (%s)",
  async (sinkThrows) => {
    const f = await fixture();
    const controller = new AbortController();
    const abort = new DOMException("Original preparation abort", "AbortError");
    const retained = `/retained/snapshot/${"a".repeat(350)}`;
    const diagnostics: string[] = [];
    try {
      let caught: unknown;
      try {
        await runPrReview({
          number: 1,
          repo: f.repo,
          config: f.config,
          state: f.state,
          provider,
          preparedInput: f.input,
          signal: controller.signal,
          dryRun: true,
          stderr: (line) => {
            diagnostics.push(line);
            f.order.push("diagnostic");
            if (sinkThrows) throw new Error("sink failed");
          },
          prepareSnapshot: async (_input, options) => {
            options?.onCleanupWarning?.(`retained artifact: ${retained}`);
            controller.abort(abort);
            throw abort;
          },
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(abort);
      expect(diagnostics).toEqual([`GitNexus snapshot cleanup: retained artifact: ${retained}`]);
      expect(f.order).toEqual(["diagnostic", "input"]);
    } finally {
      await f.close();
    }
  },
);

test("determinately oversized fresh review skips snapshot and models", async () => {
  const f = await fixture();
  let preparations = 0;
  let models = 0;
  try {
    const result = await runPrReview({
      number: 1,
      repo: f.repo,
      config: f.config,
      state: f.state,
      provider,
      runner: {
        ...runner,
        run: async (options) => {
          models++;
          return runner.run(options);
        },
      },
      preparedInput: f.input,
      fresh: true,
      dryRun: true,
      prepareSnapshot: async () => {
        preparations++;
        return { status: "not-applicable", reason: "unexpected" };
      },
    });
    expect(result.refusalReason).toBe("size");
    expect(preparations).toBe(0);
    expect(models).toBe(0);
    expect(f.order).toEqual(["input"]);
  } finally {
    await f.close();
  }
});

test.each(["cache-eligible", "verification-off", "tight-fit", "force", "gate-filterable"])(
  "admission allows production preparation: %s",
  async (kind) => {
    const f = await fixture();
    const controller = new AbortController();
    let preparations = 0;
    try {
      if (kind === "tight-fit") f.config.review.max_planned_runs = 3;
      if (kind === "gate-filterable") f.config.review.gate = "on";
      await expect(
        runPrReview({
          number: 1,
          repo: f.repo,
          config: f.config,
          state: f.state,
          provider,
          preparedInput: f.input,
          dryRun: true,
          signal: controller.signal,
          ...(kind === "cache-eligible" ? {} : { fresh: true }),
          ...(kind === "verification-off" ? { profile: "triage" } : {}),
          ...(kind === "force" ? { force: true } : {}),
          prepareSnapshot: async () => {
            preparations++;
            controller.abort(new DOMException("reached preparation", "AbortError"));
            controller.signal.throwIfAborted();
            return { status: "not-applicable", reason: "unreachable" };
          },
        }),
      ).rejects.toThrow("reached preparation");
      expect(preparations).toBe(1);
      expect(f.order).toEqual(["input"]);
    } finally {
      await f.close();
    }
  },
);

test.each(["unavailable", "throw"])(
  "production preparation failure reports before model-free configuration error: %s",
  async (failure) => {
    const f = await fixture();
    const diagnostics: string[] = [];
    try {
      await expect(
        runPrReview({
          number: 1,
          repo: f.repo,
          config: f.config,
          state: f.state,
          provider,
          preparedInput: f.input,
          dryRun: true,
          stderr: (line) => diagnostics.push(line),
          prepareSnapshot: async (_input, options) => {
            options?.onDiagnostics?.({
              phases: [{ phase: "analysis", elapsedMs: 12345 }],
              totalMs: 12345,
              leafCount: 1,
              blobBytes: 1,
              analyzerOutputBytes: 0,
              processCleanup: "settled",
              artifacts: "owned",
            });
            if (failure === "throw") throw new Error("optional preparation failed");
            return { status: "unavailable", code: "test", detail: "optional preparation failed" };
          },
        }),
      ).rejects.toThrow("review model has no direct endpoint mapping");
      expect(diagnostics.some((line) => line.includes("snapshot unavailable"))).toBe(true);
      expect(diagnostics.some((line) => line.includes('"totalMs":12345'))).toBe(true);
      expect(JSON.stringify(f.state.listRuns())).not.toContain("12345");
      expect(f.order).toEqual(["input"]);
    } finally {
      await f.close();
    }
  },
);

function readyBinding(f: Awaited<ReturnType<typeof fixture>>, calls: string[]): GitNexusGraphBinding {
  return {
    identity: {
      version: 1,
      sourceRepo: f.repo,
      headSha: f.input.head_sha,
      treeOid: "a".repeat(40),
      analyzerIdentity: "test",
    },
    cacheIdentity: "test",
    coverage: [{ file: "a.ts", applicability: "source", eligibility: "eligible" }],
    ingestion: { status: "known", files: ["a.ts"] },
    isUsable: () => true,
    withSession: async (work) =>
      work(
        async (name) => {
          calls.push(name);
          const data =
            name === "detect_changes"
              ? { changed_symbols: [{ uid: "value", filePath: "a.ts", name: "value", type: "Variable" }] }
              : name === "impact"
                ? {
                    target: { id: "value" },
                    risk: "LOW",
                    epistemic: "exact",
                    summary: { direct: 1 },
                    byDepthCounts: { "1": 1 },
                    affected_processes: [],
                  }
                : { symbol: "value", marker: "private-snapshot" };
          return { content: [{ type: "text", text: JSON.stringify(data) }] };
        },
        () => 1000,
      ),
    dispose: async () => {
      f.order.push("graph");
      return [];
    },
  };
}

function offlineConfig(f: Awaited<ReturnType<typeof fixture>>) {
  return ConfigSchema.parse({
    ...f.config,
    engine: {
      direct: {
        endpoints: { fake: { transport: "openai-compatible", base_url: "http://127.0.0.1:1" } },
        models: { "**": "fake" },
      },
    },
    models: { correctness: "fake", correctness_tests: "fake" },
    profiles: { standard: { verify: false } },
    review: { ...f.config.review, max_planned_runs: 10, escalate_on_risk: false },
    repos: [{ path: f.repo, ignore: ["private.ts"] }],
  });
}

test("host decorator delegates to the internally snapshot-bound runner with repository ignore policy", async () => {
  const f = await fixture();
  const calls: string[] = [];
  const binding = readyBinding(f, calls);
  let decorations = 0;
  let dispatches = 0;
  const admission: string[] = [];
  let requests = 0;
  const bodies: string[] = [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation((async (
    _url: Parameters<typeof globalThis.fetch>[0],
    init?: RequestInit,
  ) => {
    bodies.push(String(init?.body));
    const step = requests++;
    const message =
      step < 2
        ? {
            content: null,
            tool_calls: [
              {
                id: `call-${step}`,
                type: "function",
                function: {
                  name: "gitnexus_context",
                  arguments: JSON.stringify({ name: "value", file: step === 0 ? "a.ts" : "private.ts" }),
                },
              },
            ],
          }
        : {
            content:
              "<!-- lenses -->\ncontracts: checked, none\nlifecycle: checked, none\nerror flow: checked, none\nplaceholders/drift: checked, none\npersistence: checked, none\nconcurrency/ordering: checked, none\ninputs and boundaries: checked, none\n<!-- /lenses -->\n[]",
          };
    return Response.json({
      choices: [{ message, finish_reason: step < 2 ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 2 },
    });
  }) as typeof globalThis.fetch);
  try {
    await Bun.write(join(f.repo, "private.ts"), "secret\n");
    const result = await runPrReview({
      number: 1,
      repo: f.repo,
      config: offlineConfig(f),
      state: f.state,
      provider,
      preparedInput: f.input,
      dryRun: true,
      noCache: true,
      stdout: () => {},
      onModelExecution: () => {
        admission.push("claim");
      },
      prepareSnapshot: async () => {
        f.order.push("prepare");
        return { status: "ready", binding };
      },
      wrapRunner: (base) => {
        decorations++;
        expect(base.name).toBe("direct");
        expect(f.order).toEqual(["prepare"]);
        // This wrapper preserves all optional prototype methods and delegates to this exact base.
        return admittedRunner(base, () => {
          admission.push("decorated dispatch");
          dispatches++;
        });
      },
    });
    expect(result.exitCode).toBe(0);
    expect(decorations).toBe(1);
    expect(dispatches).toBe(1);
    expect(admission).toEqual(["decorated dispatch", "claim"]);
    expect(requests).toBe(3);
    expect(calls).toContain("detect_changes");
    expect(calls.filter((name) => name === "context")).toEqual(["context"]);
    expect(bodies[1]).toContain("private-snapshot");
    expect(bodies[2]).toContain("ignored");
    expect(f.order).toEqual(["prepare", "graph", "input"]);
  } finally {
    fetch.mockRestore();
    await f.close();
  }
});

test.each(["decoration", "dispatch"])("decorator %s failure disposes graph before input", async (failure) => {
  const f = await fixture();
  try {
    let dispatches = 0;
    await expect(
      runPrReview({
        number: 1,
        repo: f.repo,
        config: offlineConfig(f),
        state: f.state,
        provider,
        preparedInput: f.input,
        dryRun: true,
        noCache: true,
        prepareSnapshot: async () => ({ status: "ready", binding: readyBinding(f, []) }),
        wrapRunner: (base) => {
          if (failure === "decoration") throw new Error("decoration failed");
          return admittedRunner(base, () => {
            dispatches++;
            throw new Error("dispatch denied");
          });
        },
      }),
    ).rejects.toThrow(failure === "decoration" ? "decoration failed" : "review stopped (policy)");
    expect(dispatches).toBe(failure === "decoration" ? 0 : 1);
    expect(f.order).toEqual(["graph", "input"]);
  } finally {
    await f.close();
  }
});

test("snapshot telemetry stays outside route diagnostics and stdout fallback", async () => {
  const source = await readFile(new URL("../src/cli/pr.ts", import.meta.url), "utf8");
  const callback = source.slice(source.indexOf("onDiagnostics: (diagnostics) =>"));
  expect(callback.slice(0, callback.indexOf("});"))).toContain(
    "cleanupWarning(`GitNexus snapshot preparation:",
  );
  expect(callback.slice(0, callback.indexOf("});"))).not.toContain("announceRoute");
  const helper = source.slice(
    source.indexOf("const cleanupWarning ="),
    source.indexOf("const sinkOptions ="),
  );
  expect(helper).toContain("(opts.stderr ?? console.error)(text)");
  expect(helper).not.toMatch(/routeDiagnostics|human|stdout/);
});
