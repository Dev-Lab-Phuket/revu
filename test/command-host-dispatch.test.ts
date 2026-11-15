import { expect, test } from "bun:test";
import { ConfigSchema } from "../src/config.ts";
import { buildCommandHost } from "../src/feedback/command-host.ts";
import { StateDb } from "../src/state/db.ts";
import type { VcsProvider } from "../src/vcs/provider.ts";

test.each(["lost", "shutdown", "deadline"] as const)(
  "review POST fence prevents %s work",
  async (failure) => {
    const state = await StateDb.open(":memory:");
    const config = ConfigSchema.parse({ repos: [{ path: ".", post: true }] });
    const repo = config.repos[0];
    if (!repo) throw new Error("missing repo");
    let posts = 0;
    let ownershipChecks = 0;
    const dispatches: string[] = [];
    const reason = new Error(failure);
    const host = buildCommandHost({
      config,
      repo,
      repoPath: ".",
      state,
      pr: {
        repo: "o/r",
        number: 1,
        head_sha: "a".repeat(40),
        base_sha: "b".repeat(40),
        head_ref: "work",
        base_ref: "main",
        author: "human",
      },
      provider: {} as VcsProvider,
      ownsCommand: () => {
        ownershipChecks++;
        return failure !== "lost";
      },
      onDispatch: (effect) => {
        dispatches.push(effect);
        if (failure === "shutdown") host.abort(reason);
        else throw reason;
      },
      deps: {
        review: async (input) => {
          input.onBeforeReviewPost?.("a".repeat(40));
          posts++;
          return { exitCode: 0, posted: true, findings: 0, inline: 0, overflow: 0 };
        },
      },
    });
    try {
      expect(await host.opts.acquireReviewLease()).toBe(true);
      expect(
        state.claimPrCommand({
          repo: "o/r",
          pr: 1,
          comment_id: "42",
          command: "review",
          actor: "member",
          target_head: "a".repeat(40),
          body_digest: "d".repeat(64),
          claim_token: "test-claim",
          created_at: new Date().toISOString(),
        }),
      ).toBe(true);
      host.opts.onClaim?.("test-claim", "42");
      const review = host.opts.review({ profile: "standard", full: true, automatic: false });
      if (failure === "lost") await expect(review).rejects.toThrow("Command ownership lost");
      else await expect(review).rejects.toBe(reason);
      expect(ownershipChecks).toBe(1);
      expect(dispatches).toEqual(failure === "lost" ? [] : ["review-post"]);
      expect(posts).toBe(0);
      expect(host.dispatched).toBe(false);
    } finally {
      host.release();
      state.close();
    }
  },
);

test("dispatch fencing failure and shutdown at observation prevent underlying work", async () => {
  for (const shutdown of [false, true]) {
    const state = await StateDb.open(":memory:");
    const config = ConfigSchema.parse({ repos: [{ path: ".", post: true }] });
    const repo = config.repos[0];
    if (!repo) throw new Error("missing repo");
    let calls = 0;
    const runner = {
      name: "fake",
      check: async () => ({ ok: true, detail: "offline" }),
      run: async () => {
        calls++;
        throw new Error("unexpected dispatch");
      },
    };
    const host = buildCommandHost({
      config,
      repo,
      repoPath: ".",
      state,
      pr: {
        repo: "o/r",
        number: 1,
        head_sha: "a".repeat(40),
        base_sha: "b".repeat(40),
        head_ref: "work",
        base_ref: "main",
        author: "human",
      },
      provider: {} as VcsProvider,
      onDispatch: () => {
        if (shutdown) host.abort(new Error("shutdown"));
        else throw new Error("dispatch ownership lost");
      },
      deps: { runner },
    });
    try {
      expect(await host.opts.acquireReviewLease()).toBe(true);
      await expect(
        host.decorateRunner(runner).run({ agent: "reviewer", cwd: ".", prompt: "" }),
      ).rejects.toThrow(shutdown ? "shutdown" : "dispatch ownership lost");
      expect(host.dispatched).toBe(false);
      expect(calls).toBe(0);
    } finally {
      host.release();
      state.close();
    }
  }
});
