import { expect, spyOn, test } from "bun:test";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../src/config.ts";
import { processPrCommands, recoverCommandDelivery } from "../src/feedback/command-executor.ts";
import { buildCommandHost } from "../src/feedback/command-host.ts";
import { parseCommand } from "../src/feedback/commands.ts";
import { git } from "../src/input/git.ts";
import type { RunOptions, Runner } from "../src/runner/runner.ts";
import { StateDb } from "../src/state/db.ts";
import type { IssueComment, PrInfo, VcsProvider } from "../src/vcs/provider.ts";
import { executeWebhook } from "../src/webhook/execution.ts";
import { webhookClaimFence } from "../src/webhook/lifecycle.ts";
import { checkedBotReply } from "./helpers/webhook-worker/gh-responses.ts";

async function fixture() {
  const repoPath = await mkdtemp(join(tmpdir(), "revu-github-ask-"));
  await git(repoPath, ["init", "-b", "main"]);
  await git(repoPath, ["config", "user.email", "test@example.com"]);
  await git(repoPath, ["config", "user.name", "Test"]);
  await git(repoPath, ["remote", "add", "origin", "git@github.com:owner/name.git"]);
  await writeFile(join(repoPath, "a.ts"), "base\n");
  await git(repoPath, ["add", "."]);
  await git(repoPath, ["commit", "-m", "base"]);
  const base = await git(repoPath, ["rev-parse", "HEAD"]);
  await writeFile(join(repoPath, "a.ts"), "base\nhead\n");
  await git(repoPath, ["add", "."]);
  await git(repoPath, ["commit", "-m", "head"]);
  const head = await git(repoPath, ["rev-parse", "HEAD"]);
  const state = await StateDb.open(":memory:");
  const config = ConfigSchema.parse({
    repos: [{ path: repoPath, post: true }],
    models: { ask: "test/ask" },
    prices: { "test/ask": { input: 1, output: 1 } },
  });
  const repo = config.repos[0];
  if (!repo) throw new Error("repo missing");
  const pr: PrInfo = {
    repo: "owner/name",
    number: 1,
    head_sha: head,
    base_sha: base,
    head_ref: "feature",
    base_ref: "main",
    author: "owner",
    state: "OPEN",
    is_draft: true,
  };
  const at = new Date().toISOString();
  const comment: IssueComment = {
    id: "123",
    body: "@revu ask Why this change?",
    author: { login: "owner", type: "User" },
    author_association: "OWNER",
    created_at: at,
    updated_at: at,
  };
  const replies: IssueComment[] = [];
  const effects: string[] = [];
  const calls: RunOptions[] = [];
  const worktrees: string[] = [];
  const runner: Runner = {
    name: "fake",
    check: async () => ({ ok: true, detail: "offline" }),
    run: async (options) => {
      calls.push(options);
      expect(await git(options.cwd, ["rev-parse", "HEAD"])).toBe(head);
      expect(state.getPrCommand({ repo: pr.repo, pr: 1, comment_id: comment.id })).toMatchObject({
        target_head: head,
        dispatched_at: expect.any(String),
      });
      return {
        text: JSON.stringify({ answer: "Uses the new head.", citations: [{ path: "a.ts", line: 2 }] }),
        tokens_est: 1,
        steps: 1,
        usageComplete: true,
        usage: { input: 1, output: 1, cache_read: 0, cache_write: 0, reasoning: 0, turns: 1 },
      };
    },
  };
  const provider = {
    prInfo: async () => ({ ...pr }),
    collaboratorPermission: async () => "write",
    checkoutWorktree: async (_ref: unknown, destination: string) => {
      worktrees.push(destination);
      await git(repoPath, ["worktree", "add", "--detach", destination, head]);
    },
    listIssueComments: async () => [comment, ...replies],
    listOwnIssueComments: async () => replies,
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
      const reply = await checkedBotReply(String(900 + replies.length), body, at);
      replies.push(reply);
      return reply;
    },
    getIssueComment: async () => comment,
  } as unknown as VcsProvider;
  const hostInput = {
    config,
    repo,
    repoPath,
    state,
    provider,
    pr: { ...pr, head_sha: "a".repeat(40) },
    expectedBotLogin: "revu[bot]",
    deps: { runner },
  };
  const close = async () => {
    state.close();
    await rm(repoPath, { recursive: true, force: true });
  };
  const cleaned = async () => {
    for (const path of worktrees) await expect(access(path)).rejects.toThrow();
  };
  return {
    config,
    repo,
    repoPath,
    state,
    pr,
    comment,
    runner,
    provider,
    calls,
    replies,
    effects,
    hostInput,
    close,
    cleaned,
  };
}

for (const lane of ["poll", "webhook"] as const) {
  test(`${lane} answers once through Ask, pins dispatch, and mutates no review state`, async () => {
    const f = await fixture();
    const forbidden = [
      "acquirePrReviewLease",
      "setPrIgnored",
      "claimReviewAttempt",
      "upsertFinding",
      "retainOutcome",
    ].map((name) => spyOn(f.state, name as "acquirePrReviewLease"));
    try {
      if (lane === "poll") {
        f.state.initializeCommandCutoff({
          repo: f.pr.repo,
          number: 1,
          since: "1970-01-01T00:00:00.000Z",
          since_id: "0",
          after_id: "0",
        });
        const host = buildCommandHost(f.hostInput);
        await processPrCommands(host.opts);
        await processPrCommands(host.opts);
        host.release();
      } else {
        const at = new Date().toISOString();
        f.state.acquireServiceLease({ name: "webhook-worker", owner: "worker", now: at });
        f.state.admitWebhookDelivery(
          {
            repo: f.pr.repo,
            pr: 1,
            comment_id: "123",
            delivery_id: "d",
            event: "issue_comment",
            actor: "owner",
            command: "question",
            body_digest: parseCommand(f.comment.body)?.digest ?? "invalid",
            created_at: at,
            received_at: at,
          },
          { status: "pending_ack" },
        );
        const ack = f.state.claimWebhookDelivery({ delivery_id: "d", owner: "worker", lane: "ack", now: at });
        f.state.transitionWebhookDelivery({
          ...webhookClaimFence(ack),
          delivery_id: "d",
          owner: "worker",
          status: "queued",
          now: at,
        });
        const delivery = f.state.claimWebhookDelivery({
          delivery_id: "d",
          owner: "worker",
          lane: "execution",
          now: at,
        });
        if (!delivery) throw new Error("delivery missing");
        const context = {
          owner: "worker",
          signal: new AbortController().signal,
          owns: () => f.state.ownsWebhookWorker("worker"),
        };
        await executeWebhook({ mode: "execute", state: f.state, host: f.hostInput }, delivery, context);
        await executeWebhook({ mode: "execute", state: f.state, host: f.hostInput }, delivery, context);
        expect(f.state.getWebhookDelivery("d")?.status).toBe("done");
      }
      expect(f.calls).toHaveLength(1);
      expect(f.calls[0]).toMatchObject({ agent: "ask", maxTurns: 20 });
      expect(f.replies).toHaveLength(1);
      expect(f.replies[0]?.body).toContain(`Answer at \`${f.pr.head_sha.slice(0, 8)}\``);
      expect(f.replies[0]?.body).toContain(`https://github.com/owner/name/blob/${f.pr.head_sha}/a.ts#L2`);
      expect(f.replies[0]?.body).toEndWith("<!-- revu:command-reply:123 -->");
      expect(f.effects).toEqual(["eyes", "reply", "+1", "delete"]);
      for (const spy of forbidden) expect(spy).not.toHaveBeenCalled();
      expect(f.state.listOpenFindings(f.pr.repo, 1)).toEqual([]);
      const row = f.state.getPrState(f.pr.repo, 1);
      expect(row?.last_reviewed_sha ?? null).toBeNull();
      expect(row?.last_attempted_sha ?? null).toBeNull();
      const db = (f.state as unknown as { db: { query(sql: string): { all(): unknown[] } } }).db;
      for (const table of ["findings", "tui_actions", "pr_review_leases"])
        expect(db.query(`SELECT * FROM ${table}`).all()).toEqual([]);
      expect(f.state.listRuns()).toHaveLength(1);
      expect(JSON.stringify(f.state.listRuns())).not.toContain("Why this change?");
      await f.cleaned();
    } finally {
      for (const spy of forbidden) spy.mockRestore();
      await f.close();
    }
  });
}

for (const policy of ["closed", "merged", "posting", "spend", "daily", "quota"] as const) {
  test(`${policy} refusal never calls Runner`, async () => {
    const f = await fixture();
    try {
      if (policy === "closed") f.pr.state = "CLOSED";
      if (policy === "merged") f.pr.state = "MERGED";
      if (policy === "posting") f.repo.post = false;
      if (policy === "daily") f.config.poll.max_daily_cost_usd = 0;
      if (policy === "quota") f.config.review.max_planned_runs = 0;
      const host = buildCommandHost({
        ...f.hostInput,
        ...(policy === "spend" ? { canSpend: () => false } : {}),
      });
      await host.process(f.comment);
      expect(f.calls).toHaveLength(0);
      if (policy !== "posting") {
        expect(f.replies).toHaveLength(1);
        // Budget and quota limits are refusals, never "failed, ask again".
        expect(f.state.getPrCommand({ repo: f.pr.repo, pr: 1, comment_id: f.comment.id })?.status).toBe(
          "refused",
        );
        expect(f.replies[0]?.body).not.toContain("ask again");
      }
      if (policy === "daily" || policy === "quota") {
        expect(f.replies[0]?.body).toContain("Question refused by Ask");
        expect(f.state.listRuns()).toMatchObject([{ status: "refused", cost_usd: 0, cost_complete: true }]);
      }
      await f.cleaned();
    } finally {
      await f.close();
    }
  });
}

test("duplicate concurrent comments execute once; separate questions bypass a held review lease", async () => {
  const f = await fixture();
  try {
    f.state.acquirePrReviewLease({
      repo: f.pr.repo,
      pr: 1,
      owner: "review",
      staleBefore: new Date(0).toISOString(),
    });
    const a = buildCommandHost(f.hostInput);
    const b = buildCommandHost(f.hostInput);
    await Promise.all([a.process(f.comment), b.process(f.comment)]);
    expect(f.calls).toHaveLength(1);
    f.comment.body = "@revu ask Edited question text?";
    await buildCommandHost(f.hostInput).process(f.comment);
    expect(f.calls).toHaveLength(1);
    f.comment.id = "124";
    f.comment.body = "@revu Why this change?";
    await buildCommandHost(f.hostInput).process(f.comment);
    expect(f.calls).toHaveLength(2);
    expect(f.replies).toHaveLength(2);
  } finally {
    await f.close();
  }
});

test("closing between eligibility read and Ask preparation prevents inference", async () => {
  const f = await fixture();
  let reads = 0;
  f.provider.prInfo = async () => ({ ...f.pr, state: ++reads === 1 ? "OPEN" : "CLOSED" });
  try {
    await buildCommandHost(f.hostInput).process(f.comment);
    expect(f.calls).toHaveLength(0);
    expect(f.replies).toHaveLength(1);
    await f.cleaned();
  } finally {
    await f.close();
  }
});

for (const failure of ["runner", "cancel", "stale", "closed-after"] as const) {
  test(`${failure} result does not rerun and cleans its worktree`, async () => {
    const f = await fixture();
    const abort = new AbortController();
    const original = f.runner.run;
    f.runner.run = async (options) => {
      if (failure === "runner") {
        f.calls.push(options);
        throw new Error("<html>@revu hostile failure</html>");
      }
      if (failure === "cancel") {
        f.calls.push(options);
        abort.abort();
        throw new DOMException("cancelled", "AbortError");
      }
      const result = await original(options);
      if (failure === "stale") f.pr.head_sha = "c".repeat(40);
      if (failure === "closed-after") f.pr.state = "CLOSED";
      return result;
    };
    try {
      const host = buildCommandHost({ ...f.hostInput, signal: abort.signal });
      await host.process(f.comment);
      expect(f.calls).toHaveLength(1);
      await f.cleaned();
      if (failure === "stale") expect(f.replies[0]?.body).toContain("Stale answer");
      if (failure === "closed-after") expect(f.replies[0]?.body).toContain("answer not delivered");
      if (failure === "runner") expect(f.replies[0]?.body).not.toContain("<html>");
      if (failure !== "cancel") {
        await buildCommandHost(f.hostInput).process(f.comment);
        expect(f.calls).toHaveLength(1);
      }
    } finally {
      await f.close();
    }
  });
}

for (const crash of ["before-post", "after-post"] as const) {
  test(`${crash} durable answer retry adopts marker without inference or duplicate POST`, async () => {
    const f = await fixture();
    const original = f.provider.postIssueComment;
    if (!original) throw new Error("posting missing");
    let attempts = 0;
    f.provider.postIssueComment = async (...args) => {
      attempts++;
      if (attempts === 1) {
        if (crash === "after-post") await original(...args);
        throw new Error("lost response");
      }
      return original(...args);
    };
    try {
      const host = buildCommandHost(f.hostInput);
      await host.process(f.comment);
      expect(f.calls).toHaveLength(1);
      const receipt = f.state.getPrCommand({ repo: f.pr.repo, pr: 1, comment_id: "123" });
      expect(receipt?.reply).toContain("Answer at");
      expect(receipt?.status).toBe("completed");
      await recoverCommandDelivery({ ...host.opts, now: () => Date.now() + 3_600_000 });
      expect(f.replies).toHaveLength(1);
      expect(attempts).toBe(crash === "after-post" ? 1 : 2);
      expect(f.calls).toHaveLength(1);
    } finally {
      await f.close();
    }
  });
}
