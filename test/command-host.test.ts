import { expect, spyOn, test } from "bun:test";
import { buildCommandHost, reviewModelOverrides } from "../src/cli/command-host.ts";
import { ConfigSchema } from "../src/config.ts";
import { StateDb } from "../src/state/db.ts";
import type { PrInfo, VcsProvider } from "../src/vcs/provider.ts";

const pr: PrInfo = {
  repo: "owner/repo",
  number: 12,
  head_sha: "a".repeat(40),
  base_sha: "b".repeat(40),
  author: "human",
  base_ref: "main",
  head_ref: "feature",
};
const intent = { profile: "standard", full: true, automatic: false } as const;
function config() {
  return ConfigSchema.parse({ repos: [{ path: ".", post: true, teachers: ["Teacher"] }] });
}
test("review model overrides retain maintainability and exclude non-review stages", () => {
  expect(
    reviewModelOverrides({ maintainability: "offline/model", classifier: "offline/classifier" }),
  ).toEqual({
    maintainability: "offline/model",
  });
});
test("command review leaves snapshot-bound runner construction to the review pipeline", async () => {
  const state = await StateDb.open(":memory:");
  const c = config();
  const repo = c.repos[0];
  if (!repo) throw new Error("missing repo fixture");
  const host = buildCommandHost({
    config: c,
    repo,
    repoPath: ".",
    pr,
    state,
    provider: {} as VcsProvider,
    deps: {
      review: async (opts) => {
        expect(opts.runner).toBeUndefined();
        expect(opts.wrapRunner).toBeDefined();
        return { exitCode: 0, posted: false, findings: 0, inline: 0, overflow: 0 };
      },
    },
  });
  try {
    await host.opts.review(intent);
  } finally {
    host.release();
    state.close();
  }
});
test("construction is lazy; options preserve execution facts and posted review receipt", async () => {
  const state = await StateDb.open(":memory:");
  const acquire = spyOn(state, "acquirePrReviewLease");
  const release = spyOn(state, "releasePrReviewLease");
  const c = config();
  const repo = c.repos[0];
  if (!repo) throw new Error("missing repo fixture");
  const preflight = async () => {};
  const canSpend = () => true;
  let calls = 0;
  const host = buildCommandHost({
    config: c,
    repo,
    repoPath: ".",
    pr,
    state,
    provider: {} as VcsProvider,
    expectedBotLogin: "revu[bot]",
    replyAuthorLogin: "revu[bot]",
    preflightReview: preflight,
    canSpend,
    deps: {
      runner: {
        name: "fake",
        check: async () => ({ ok: true, detail: "offline" }),
        run: async () => {
          throw new Error("must not execute");
        },
      },
      review: async (opts) => {
        calls++;
        expect(opts.force).toBe(false);
        expect(opts.full).toBe(true);
        expect(opts.automatic).toBe(false);
        expect(opts.profile).toBe("standard");
        expect(opts.signal).toBe(host.reviewSignal);
        expect(opts.runner?.name).toBe("fake");
        expect(opts.wrapRunner).toBeDefined();
        if (!opts.runner || !opts.wrapRunner) throw new Error("missing runner decoration");
        expect(opts.wrapRunner(opts.runner, "a".repeat(40)).name).toBe(opts.runner.name);
        return { exitCode: 0, posted: true, runId: "review-run", findings: 0, inline: 0, overflow: 0 };
      },
    },
  });
  try {
    expect(acquire).not.toHaveBeenCalled();
    expect(calls).toBe(0);
    expect(host.opts.teachers).toEqual(new Set(["teacher"]));
    expect(host.opts.expectedBotLogin).toBe("revu[bot]");
    expect(host.opts.canSpend).toBe(canSpend);
    expect(host.opts.preflightReview).toBe(preflight);
    expect(await host.opts.acquireReviewLease()).toBe(true);
    expect(await host.opts.acquireReviewLease()).toBe(true);
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(await host.opts.review(intent)).toEqual({ runId: "review-run", posted: true });
  } finally {
    host.release();
    host.release();
    expect(release).toHaveBeenCalledTimes(1);
    acquire.mockRestore();
    release.mockRestore();
    state.close();
  }
});
test("failure uses the same cleanup path and releases ownership", async () => {
  const state = await StateDb.open(":memory:");
  const release = spyOn(state, "releasePrReviewLease");
  const c = config();
  const repo = c.repos[0];
  if (!repo) throw new Error("missing repo fixture");
  const host = buildCommandHost({
    config: c,
    repo,
    repoPath: ".",
    pr,
    state,
    provider: {} as VcsProvider,
    deps: {
      runner: {
        name: "fake",
        check: async () => ({ ok: true, detail: "offline" }),
        run: async () => {
          throw new Error("unexpected");
        },
      },
      review: async () => {
        throw new Error("review failed");
      },
    },
  });
  try {
    expect(await host.opts.acquireReviewLease()).toBe(true);
    await expect(host.opts.review(intent)).rejects.toThrow("review failed");
  } finally {
    host.release();
    expect(release).toHaveBeenCalledTimes(1);
    release.mockRestore();
    state.close();
  }
});
