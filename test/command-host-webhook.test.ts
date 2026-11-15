import { expect, spyOn, test } from "bun:test";
import { ConfigSchema } from "../src/config.ts";
import { buildCommandHost } from "../src/feedback/command-host.ts";
import { SubscriptionAdmissionDeferredError } from "../src/runner/codex-route.ts";
import type { Runner } from "../src/runner/runner.ts";
import { StateDb } from "../src/state/db.ts";
import type { IssueComment, PrInfo, VcsProvider } from "../src/vcs/provider.ts";
import { checkedBotReply } from "./helpers/webhook-worker/gh-responses.ts";

const pr: PrInfo = {
  repo: "o/r",
  number: 12,
  head_sha: "a".repeat(40),
  base_sha: "b".repeat(40),
  author: "human",
  base_ref: "main",
  head_ref: "feature",
};
const comment: IssueComment = {
  id: "123",
  body: "@revu review",
  author: { login: "member", type: "User" },
  author_association: "MEMBER",
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
};
const intent = { profile: "standard", full: true, automatic: false } as const;
async function claimExecution(host: ReturnType<typeof buildCommandHost>, state: StateDb) {
  expect(await host.opts.acquireReviewLease()).toBe(true);
  expect(
    state.claimPrCommand({
      repo: pr.repo,
      pr: pr.number,
      comment_id: comment.id,
      command: "review",
      actor: "member",
      target_head: pr.head_sha,
      body_digest: "d".repeat(64),
      claim_token: "test-claim",
      created_at: comment.created_at,
    }),
  ).toBe(true);
  host.opts.onClaim?.("test-claim", comment.id);
}
function fixture() {
  const config = ConfigSchema.parse({ repos: [{ path: ".", post: true }] });
  const repo = config.repos[0];
  if (!repo) throw new Error("missing repo");
  const effects: string[] = [];
  const runner: Runner = {
    name: "fake",
    check: async () => ({ ok: true, detail: "offline" }),
    signature: async () => "fake-signature",
    freezeRoutes: async () => {},
    run: async () => {
      effects.push("run");
      return {
        text: "[]",
        tokens_est: 0,
        steps: 0,
        usage: { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0, turns: 0 },
      };
    },
  };
  const provider = {
    collaboratorPermission: async () => "write",
    listIssueCommentReactions: async () => [],
    addIssueCommentReaction: async (_ref: unknown, _id: string, content: string) => {
      effects.push(content);
      return { id: "7" };
    },
    deleteIssueCommentReaction: async () => {
      effects.push("delete");
      return "deleted";
    },
    postIssueComment: async (_ref: unknown, body: string) => {
      effects.push("reply");
      return checkedBotReply("999", body, comment.created_at);
    },
  } as unknown as VcsProvider;
  return { config, repo, effects, runner, provider };
}

for (const injected of [false, true]) {
  test(`webhook review decorates the snapshot-bound runner with ${injected ? "injected" : "pipeline-owned"} construction`, async () => {
    const state = await StateDb.open(":memory:");
    const f = fixture();
    const host = buildCommandHost({
      ...f,
      expectedBotLogin: "revu[bot]",
      state,
      repoPath: ".",
      pr,
      onDispatch: () => f.effects.push("dispatch"),
      deps: {
        ...(injected ? { runner: f.runner } : {}),
        review: async (options) => {
          expect(options.runner).toBe(injected ? f.runner : undefined);
          if (!options.wrapRunner) throw new Error("missing runner decorator");
          const runner = options.wrapRunner(options.runner ?? f.runner, "a".repeat(40));
          await runner.freezeRoutes?.([], () => {});
          expect(await runner.signature?.()).toBe("fake-signature");
          expect(host.dispatched).toBe(false);
          await runner.run({ agent: "reviewer", prompt: "", cwd: "." });
          return { exitCode: 0, posted: true, findings: 0, inline: 0, overflow: 0 };
        },
      },
    });
    try {
      await claimExecution(host, state);
      await host.opts.review(intent);
      expect(host.dispatched).toBe(true);
      expect(f.effects).toEqual(["dispatch", "run"]);
    } finally {
      host.release();
      state.close();
    }
  });
}

test.each(["execution-digest", null])(
  "webhook host retains an implemented execution signature returning %s",
  async (digest) => {
    const state = await StateDb.open(":memory:");
    const f = fixture();
    class CustomRunner {
      name = "custom";
      check = f.runner.check;
      run = f.runner.run;
      async signature() {
        return "fake-signature";
      }
      async executionSignature(model: string, agent: string) {
        expect(this === base).toBe(true);
        expect([model, agent]).toEqual(["model", "reviewer"]);
        return digest;
      }
    }
    const base = new CustomRunner();
    const host = buildCommandHost({ ...f, state, repoPath: ".", pr });
    try {
      const wrapped = host.decorateRunner(base);
      expect(wrapped.executionSignature).toBeDefined();
      expect(await wrapped.executionSignature?.("model", "reviewer")).toBe(digest);
      expect(host.dispatched).toBe(false);
      expect(f.effects).toEqual([]);
    } finally {
      host.release();
      state.close();
    }
  },
);

for (const source of ["host", "input", "deps", "run"] as const) {
  test(`${source} cancellation reaches pending underlying Runner work`, async () => {
    const state = await StateDb.open(":memory:");
    const f = fixture();
    const external = new AbortController();
    const reason = new Error(`${source} cancelled`);
    const entered = Promise.withResolvers<AbortSignal>();
    f.runner.run = async (options) => {
      const signal = options.signal;
      if (!signal) throw new Error("missing runner signal");
      entered.resolve(signal);
      return await new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    };
    const host = buildCommandHost({
      ...f,
      expectedBotLogin: "revu[bot]",
      state,
      repoPath: ".",
      pr,
      ...(source === "input" ? { signal: external.signal } : {}),
      deps: { runner: f.runner, signal: source === "deps" ? external.signal : undefined },
    });
    try {
      expect(await host.opts.acquireReviewLease()).toBe(true);
      const pending = host.decorateRunner(f.runner).run({
        agent: "reviewer",
        prompt: "",
        cwd: ".",
        signal: source === "run" ? external.signal : undefined,
      });
      const received = await entered.promise;
      expect(received.aborted).toBe(false);
      expect(host.dispatched).toBe(true);
      if (source === "host") host.abort(reason);
      else external.abort(reason);
      expect(received.aborted).toBe(true);
      expect(received.reason).toBe(reason);
      await expect(pending).rejects.toBe(reason);
    } finally {
      host.abort(reason);
      host.release();
      state.close();
    }
  });
}

for (const command of ["ignore", "fix"]) {
  for (const ownsCommand of [undefined, () => true]) {
    test(`shutdown fences ${command} after pending authorization with ${ownsCommand ? "retained" : "implicit"} ownership`, async () => {
      const state = await StateDb.open(":memory:");
      const f = fixture();
      const permission = Promise.withResolvers<"write">();
      const entered = Promise.withResolvers<void>();
      f.provider.collaboratorPermission = async () => {
        entered.resolve();
        return await permission.promise;
      };
      const claim = spyOn(state, "claimPrCommand");
      const ignored = spyOn(state, "setPrIgnored");
      const host = buildCommandHost({
        ...f,
        expectedBotLogin: "revu[bot]",
        state,
        repoPath: ".",
        pr,
        ownsCommand,
        deps: { runner: f.runner },
      });
      try {
        const pending = host.process({ ...comment, body: `@revu ${command}` });
        await entered.promise;
        host.abort(new Error("shutdown"));
        permission.resolve("write");
        expect((await pending).dispatch).toBe("lost");
        expect(claim).not.toHaveBeenCalled();
        expect(ignored).not.toHaveBeenCalled();
        expect(state.getPrCommand({ repo: pr.repo, pr: pr.number, comment_id: comment.id })).toBeNull();
        expect(f.effects).toEqual([]);
        expect(host.dispatched).toBe(false);
      } finally {
        claim.mockRestore();
        ignored.mockRestore();
        host.release();
        state.close();
      }
    });
  }
}

test("webhook host observes actual Runner invocation, not route preparation, and exposes abort", async () => {
  const state = await StateDb.open(":memory:");
  const f = fixture();
  const host = buildCommandHost({
    ...f,
    state,
    repoPath: ".",
    pr,
    onDispatch: () => {
      f.effects.push("dispatch");
    },
    deps: { runner: f.runner },
  });
  try {
    expect(await host.opts.acquireReviewLease()).toBe(true);
    const runner = host.decorateRunner(f.runner);
    await runner.freezeRoutes?.([], () => {});
    await runner.signature?.();
    expect(host.dispatched).toBe(false);
    await runner.run({ agent: "reviewer", prompt: "", cwd: "." });
    await runner.run({ agent: "reviewer", prompt: "", cwd: "." });
    expect(f.effects).toEqual(["dispatch", "run", "run"]);
    expect(host.dispatched).toBe(true);
    host.abort(new Error("shutdown"));
    expect(host.reviewSignal.aborted).toBe(true);
    await expect(runner.run({ agent: "reviewer", prompt: "", cwd: "." })).rejects.toThrow("shutdown");
    expect(f.effects).toHaveLength(3);
  } finally {
    host.release();
    state.close();
  }
});

test("live daily guard rejects before dispatch observation", async () => {
  const state = await StateDb.open(":memory:");
  const f = fixture();
  f.config.poll.max_daily_cost_usd = 0;
  const host = buildCommandHost({ ...f, state, repoPath: ".", pr, deps: { runner: f.runner } });
  try {
    expect(await host.opts.acquireReviewLease()).toBe(true);
    await expect(
      host.decorateRunner(f.runner).run({ agent: "reviewer", prompt: "", cwd: "." }),
    ).rejects.toThrow("Daily dollar budget");
    expect(host.dispatched).toBe(false);
    expect(f.effects).toEqual([]);
  } finally {
    host.release();
    state.close();
  }
});

test("lease denial defers without claiming receipt or dispatching", async () => {
  const state = await StateDb.open(":memory:");
  const f = fixture();
  state.acquirePrReviewLease({
    repo: pr.repo,
    pr: pr.number,
    owner: "other",
    staleBefore: new Date(0).toISOString(),
  });
  const claim = spyOn(state, "claimPrCommand");
  const host = buildCommandHost({ ...f, state, repoPath: ".", pr, deps: { runner: f.runner } });
  try {
    expect((await host.process(comment)).dispatch).toBe("deferred");
    expect(claim).not.toHaveBeenCalled();
    expect(host.dispatched).toBe(false);
    expect(f.effects).toEqual([]);
  } finally {
    claim.mockRestore();
    state.close();
  }
});

for (const deferred of [true, false]) {
  test(`preflight ${deferred ? "admission deferral" : "terminal failure"} preserves shared executor lifecycle`, async () => {
    const state = await StateDb.open(":memory:");
    const f = fixture();
    const order: string[] = [];
    const acquire = spyOn(state, "acquirePrReviewLease");
    const claim = spyOn(state, "claimPrCommand");
    const release = spyOn(state, "releasePrReviewLease");
    const host = buildCommandHost({
      ...f,
      expectedBotLogin: "revu[bot]",
      state,
      repoPath: ".",
      pr,
      deps: { runner: f.runner },
      preflightReview: async () => {
        expect(acquire).toHaveBeenCalledTimes(1);
        expect(claim).not.toHaveBeenCalled();
        order.push("preflight");
        if (deferred)
          throw new SubscriptionAdmissionDeferredError({
            classification: "known",
            resetsAt: Date.now() + 60_000,
          });
        throw new Error("invalid endpoint");
      },
    });
    try {
      const result = await host.process(comment);
      expect(result.dispatch).toBe(deferred ? "deferred" : "terminal");
      if (!deferred) expect(result.status).toBe("failed");
      expect(order).toEqual(["preflight"]);
      expect(host.dispatched).toBe(false);
      expect(release).toHaveBeenCalledTimes(1);
      if (deferred) {
        expect(claim).not.toHaveBeenCalled();
        expect(f.effects).toEqual([]);
      } else {
        expect(state.getPrCommand({ repo: pr.repo, pr: pr.number, comment_id: comment.id })?.status).toBe(
          "failed",
        );
        expect(f.effects).toEqual(["eyes", "reply", "confused", "delete"]);
      }
    } finally {
      host.release();
      acquire.mockRestore();
      claim.mockRestore();
      release.mockRestore();
      state.close();
    }
  });
}

test("review callback retains guards and releases lease on both completion and failure", async () => {
  for (const failure of [false, true]) {
    const state = await StateDb.open(":memory:");
    const f = fixture();
    const release = spyOn(state, "releasePrReviewLease");
    const host = buildCommandHost({
      ...f,
      expectedBotLogin: "revu[bot]",
      state,
      repoPath: ".",
      pr,
      deps: {
        runner: f.runner,
        review: async (options) => {
          expect(options.force).toBe(false);
          expect(options.full).toBe(true);
          expect(options.automatic).toBe(false);
          expect(options.profile).toBe(intent.profile);
          if (failure) throw new Error("review failed");
          return { exitCode: 0, posted: true, findings: 0, inline: 0, overflow: 0 };
        },
      },
    });
    try {
      await host.process(comment);
      expect(release).toHaveBeenCalledTimes(1);
      expect(state.getPrCommand({ repo: pr.repo, pr: pr.number, comment_id: comment.id })?.status).toBe(
        failure ? "failed" : "completed",
      );
      expect(host.dispatched).toBe(false);
    } finally {
      host.release();
      release.mockRestore();
      state.close();
    }
  }
});
