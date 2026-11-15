import { ConfigSchema } from "../../../src/config.ts";
import type { Runner } from "../../../src/runner/runner.ts";
import { StateDb } from "../../../src/state/db.ts";
import type { IssueComment, PrInfo, VcsProvider } from "../../../src/vcs/provider.ts";
import { VirtualWebhookClock } from "./clock.ts";
import { checkedIssueComment } from "./gh-responses.ts";

export async function serviceFixture() {
  const state = await StateDb.open(":memory:");
  const clock = new VirtualWebhookClock();
  const at = new Date(clock.now()).toISOString();
  const config = ConfigSchema.parse({
    github: { auth: "app", app_id: 1 },
    repos: [{ path: ".", post: true }],
  });
  const repositories = [{ repo: "o/r", installationId: 1, expectedBotLogin: "revu[bot]" }];
  const effects: string[] = [];
  const comment = await checkedIssueComment({
    id: "123",
    body: "@revu review",
    author: { login: "owner", type: "User" },
    author_association: "OWNER",
    created_at: at,
    updated_at: at,
  });
  const pr: PrInfo = {
    repo: "o/r",
    number: 1,
    author: "owner",
    state: "OPEN",
    head_sha: "a".repeat(40),
    base_sha: "b".repeat(40),
    head_ref: "feature",
    base_ref: "main",
  };
  const posted: IssueComment[] = [];
  const remoteReactions = new Map<string, { id: string; user: { login: string } }>();
  const provider = {
    prInfo: async () => pr,
    getIssueComment: async () => comment,
    collaboratorPermission: async () => "write",
    listIssueComments: async () => posted,
    addIssueCommentReaction: async (_ref: unknown, _id: string, content: string) => {
      effects.push(content);
      const reaction = { id: content === "eyes" ? "4" : "5", user: { login: "revu[bot]" } };
      remoteReactions.set(content, reaction);
      return reaction;
    },
    listIssueCommentReactions: async (_ref: unknown, _id: string, { content }: { content: string }) =>
      remoteReactions.has(content) ? [remoteReactions.get(content)] : [],
    deleteIssueCommentReaction: async () => {
      effects.push("delete");
      remoteReactions.delete("eyes");
      return "deleted";
    },
    postIssueComment: async (_ref: unknown, body: string) => {
      effects.push("reply");
      const reply = await checkedIssueComment({
        ...comment,
        id: "999",
        body,
        author: { login: "revu[bot]", type: "Bot" },
      });
      posted.push(reply);
      return reply;
    },
  } as unknown as VcsProvider;
  const runner: Runner = {
    name: "fake",
    check: async () => ({ ok: true, detail: "offline" }),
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
  const enqueue = (id = "d") =>
    state.admitWebhookDelivery(
      {
        delivery_id: id,
        repo: pr.repo,
        pr: pr.number,
        comment_id: comment.id,
        event: "issue_comment",
        actor: "owner",
        command: "review",
        body_digest: "c".repeat(64),
        created_at: at,
        received_at: at,
      },
      { status: "pending_ack" },
    );
  state.acquireServiceLease({ name: "webhook-worker", owner: "worker", now: at });
  return {
    state,
    clock,
    at,
    config,
    repositories,
    effects,
    comment,
    pr,
    provider,
    runner,
    enqueue,
    key: { repo: pr.repo, pr: pr.number, comment_id: comment.id },
  };
}
