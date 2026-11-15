import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../src/config.ts";
import { processPrCommand } from "../src/feedback/command-executor.ts";
import {
  COMMAND_BODY_LIMIT,
  commandDigest,
  isCommandReply,
  parseCommand,
  questionRefusal,
} from "../src/feedback/commands.ts";
import { authorizeCommand } from "../src/feedback/trust.ts";
import { StateDb } from "../src/state/db.ts";
import type { IssueComment, PrInfo, VcsProvider } from "../src/vcs/provider.ts";
import { acknowledgeWebhook } from "../src/webhook/acknowledgement.ts";
import { executeWebhook } from "../src/webhook/execution.ts";
import { decideWebhookIntake } from "../src/webhook/intake.ts";
import {
  COMMAND_EXECUTION_LEASE_TABLE,
  COMMAND_PUBLICATION_TABLE,
  isSpendCandidate,
  recordsReviewAttempt,
} from "../src/webhook/lifecycle.ts";
import { checkedBotReply } from "./helpers/webhook-worker/gh-responses.ts";

const head = "a".repeat(40);
const at = "2026-11-05T00:00:00.000Z";
const ref: PrInfo = {
  repo: "owner/repo",
  number: 1,
  author: "author",
  head_sha: head,
  base_sha: "b".repeat(40),
  head_ref: "feature",
  base_ref: "main",
  is_draft: false,
};

for (const [body, question] of [
  ["@revu ask Why is this safe?", "Why is this safe?"],
  ["\r\n@REVU\task  Why here?\r\nAnd there?  ", "Why here?\r\nAnd there?"],
  ["@revu Why is this safe?\nExplain it.", "Why is this safe?\nExplain it."],
  ["@revu ask\nWhy now?", "Why now?"],
  ["@revu unknown words", "unknown words"],
] as const)
  test(`recognizes question ${JSON.stringify(body)}`, () => {
    expect(parseCommand(body)).toEqual({ command: "question", digest: commandDigest(body), question });
    expect(isCommandReply(body)).toBe(true);
  });

for (const body of [
  "@revu reveiw",
  "@revu WHY?",
  "@revu review please",
  "@revu fix everything",
  "@revu ignore this",
  "@revu ultrareview now",
  "@revu\nwhy now?",
  "@revu \nwhy now?",
  " @revu ask why?",
  "\t@revu ask why?",
  "> @revu ask why?",
  "> quote\n@revu ask why?",
  "```md\n@revu ask why?\n```",
  "~~~\n@revu why now?\n~~~",
  "`@revu why now?`",
  "hello @revu why now?",
  "hello\n@revu why now?",
])
  test(`does not promote unsupported syntax ${JSON.stringify(body)}`, () =>
    expect(parseCommand(body)).toBeUndefined());

for (const control of ["review", "ultrareview", "ignore", "fix"] as const)
  test(`preserves exact ${control} precedence`, () => {
    const body = `\n@ReVu ${control}\t\nWhy does this run?`;
    expect(parseCommand(body)).toEqual({ command: control, digest: commandDigest(body) });
    expect(parseCommand(`@revu ${control} please\nask why?`)).toBeUndefined();
  });

test("bounds Unicode questions and never retains rejected text", () => {
  for (const question of ["x".repeat(2000), "😀".repeat(2000)])
    expect(parseCommand(`@revu ask ${question}`)).toEqual({
      command: "question",
      digest: commandDigest(`@revu ask ${question}`),
      question,
    });
  for (const body of ["@revu ask", "@revu ask \n \t"])
    expect(parseCommand(body)).toEqual({
      command: "question",
      digest: commandDigest(body),
      question_error: "empty",
    });
  for (const body of [
    `@revu ask ${"😀".repeat(2001)}`,
    `@revu Why ${"x".repeat(2000)}`,
    `@revu ask why?${" ".repeat(COMMAND_BODY_LIMIT)}`,
  ]) {
    expect(parseCommand(body)).toEqual({
      command: "question",
      digest: commandDigest(body),
      question_error: "too-long",
    });
    expect(parseCommand(body)).not.toHaveProperty("question");
  }
  expect(questionRefusal("empty")).toContain("Usage:");
  expect(questionRefusal("too-long")).toContain("2,000");
  expect(questionRefusal()).toContain("Question text unavailable");
});

test("questions require spend trust, not author or teacher trust", async () => {
  const base = {
    command: "question" as const,
    self: false,
    author: "actor",
    prAuthor: "author",
    teachers: new Set(["teacher"]),
    permissions: new Map<string, boolean>(),
    provider: { collaboratorPermission: async () => "read" } as unknown as VcsProvider,
    ref,
  };
  for (const author of ["actor", "author", "teacher"])
    expect(await authorizeCommand({ ...base, author })).toBe(false);
  for (const association of ["OWNER", "MEMBER", "COLLABORATOR"])
    expect(await authorizeCommand({ ...base, association })).toBe(true);
  for (const permission of ["write", "maintain", "admin"])
    expect(
      await authorizeCommand({
        ...base,
        permissions: new Map(),
        provider: { collaboratorPermission: async () => permission } as unknown as VcsProvider,
      }),
    ).toBe(true);
  for (const unsafe of [{ self: true }, { authorIsBot: true }, { performedViaGithubApp: true }])
    expect(await authorizeCommand({ ...base, association: "OWNER", ...unsafe })).toBe(false);
  const failures: string[] = [];
  expect(
    await authorizeCommand({
      ...base,
      permissions: new Map(),
      provider: {
        collaboratorPermission: async () => {
          throw new Error("offline");
        },
      } as unknown as VcsProvider,
      onFailure: (message) => failures.push(message),
    }),
  ).toBe(false);
  expect(failures).toHaveLength(1);
});

function intake(body: string, patch: Record<string, unknown> = {}) {
  return decideWebhookIntake({
    event: "issue_comment",
    deliveryId: "delivery",
    receivedAt: at,
    repositories: [{ repo: ref.repo, installationId: 42, expectedBotLogin: "revu[bot]" }],
    payload: {
      action: "created",
      repository: { full_name: ref.repo },
      installation: { id: 42 },
      issue: { number: 1, pull_request: {} },
      comment: { id: 123, body, user: { login: "human", type: "User" }, created_at: at, ...patch },
    },
  });
}

test("intake classifies questions as metadata-only candidates for live authorization", () => {
  for (const body of ["@revu ask why?", "@revu Why here?", "@revu ask", `@revu ask ${"x".repeat(2001)}`]) {
    const result = intake(body);
    expect(result.kind).toBe("accepted");
    if (result.kind !== "accepted") throw new Error("not accepted");
    expect(result.delivery.command).toBe("question");
    expect(result.delivery).not.toHaveProperty("question");
    expect(result.delivery).not.toHaveProperty("body");
  }
  for (const patch of [
    { user: { login: "bot", type: "Bot" } },
    { user: { login: "revu[bot]", type: "User" } },
    { performed_via_github_app: {} },
    { user: null },
    { id: 1.5 },
  ])
    expect(intake("@revu ask why?", patch)).toEqual({ kind: "ignored" });
  expect(intake("@revu ask why?\n<!-- revu:0123456789012345678901234567890123456789 -->")).toEqual({
    kind: "ignored",
  });
  expect(COMMAND_EXECUTION_LEASE_TABLE.question).toBe(false);
  expect(COMMAND_PUBLICATION_TABLE.question).toBeNull();
  expect(isSpendCandidate("question")).toBe(false);
  expect(recordsReviewAttempt("question")).toBe(false);
});

function claim(comment_id = "123") {
  return {
    repo: ref.repo,
    pr: 1,
    comment_id,
    command: "question",
    actor: "human",
    target_head: head,
    body_digest: commandDigest("public input"),
    created_at: at,
    claim_token: `token-${comment_id}`,
  };
}

test("existing database migrates idempotently and retains bounded immutable receipts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-question-migration-"));
  const path = join(dir, "state.db");
  try {
    let state = await StateDb.open(path);
    state.claimPrCommand({ ...claim(), command: "ignore" });
    state.close();
    const db = new Database(path);
    db.exec("ALTER TABLE pr_commands DROP COLUMN question");
    db.exec("ALTER TABLE pr_commands DROP COLUMN question_error");
    db.close();
    state = await StateDb.open(path);
    expect(state.getPrCommand(claim())).toMatchObject({
      command: "ignore",
      question: null,
      question_error: null,
    });
    expect(state.claimPrCommand({ ...claim("124"), question: "😀".repeat(2000) })).toBe(true);
    expect(state.claimPrCommand({ ...claim("124"), question: "edited question" })).toBe(false);
    expect(state.getPrCommand(claim("124"))?.question).toBe("😀".repeat(2000));
    for (const question_error of ["empty", "too-long"] as const) {
      const key = claim(question_error === "empty" ? "125" : "126");
      expect(state.claimPrCommand({ ...key, question_error })).toBe(true);
      expect(state.getPrCommand(key)).toMatchObject({ question: null, question_error });
    }
    for (const invalid of [
      { question: "x".repeat(2001) },
      { question: " " },
      { question: " padded " },
      { question: "ok", question_error: "empty" as const },
      { command: "ignore", question: "why now?" },
    ])
      expect(() => state.claimPrCommand({ ...claim("127"), ...invalid })).toThrow("invalid command question");
    state.close();
    state = await StateDb.open(path);
    expect(state.getPrCommand(claim("124"))?.question).toBe("😀".repeat(2000));
    // Receive-only is an observation, never a receipt or execution claim.
    const result = state.admitWebhookDelivery({
      delivery_id: "observed-question",
      event: "issue_comment",
      repo: ref.repo,
      pr: 1,
      comment_id: "128",
      actor: "human",
      body_digest: commandDigest("@revu ask why?"),
      command: "question",
      created_at: at,
      received_at: at,
    });
    expect(result.status).toBe("inserted");
    expect(state.getWebhookDelivery("observed-question")?.status).toBe("observed");
    expect(state.nextWebhookDelivery("execution", at)).toBeNull();
    expect(state.getPrCommand(claim("128"))).toBeNull();
    state.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("authorized questions fail closed without a question executor, review lease, Runner or PR state changes", async () => {
  const state = await StateDb.open(":memory:");
  const replies: string[] = [];
  let leases = 0;
  const vcs = {
    postIssueComment: async (_: unknown, body: string) => {
      replies.push(body);
      return "999";
    },
    addIssueCommentReaction: async () => undefined,
    listIssueComments: async () => [],
    listIssueCommentReactions: async () => [],
    collaboratorPermission: async () => "write",
  } as unknown as VcsProvider;
  try {
    const options = {
      state,
      ref,
      vcs,
      post: true,
      now: () => Date.parse(at),
      acquireReviewLease: () => {
        leases++;
        return false;
      },
      review: async () => {
        throw new Error("must not review");
      },
    };
    for (const [id, body, message] of [
      ["101", "@revu ask Why now?", "Question text unavailable"],
      ["102", "@revu Why here?", "Question text unavailable"],
      ["103", "@revu ask", "Usage:"],
      ["104", `@revu ask ${"x".repeat(2001)}`, "2,000"],
    ] as const) {
      const comment = {
        id,
        body,
        author: { login: "human", type: "User" },
        author_association: "MEMBER",
        created_at: at,
        updated_at: at,
      } as IssueComment;
      const result = await processPrCommand(options, comment);
      expect(result.status).toBe("refused");
      expect(state.getPrCommand({ repo: ref.repo, pr: 1, comment_id: id })?.reply).toContain(message);
      expect((await processPrCommand(options, comment)).dispatch).toBe("superseded");
    }
    expect(leases).toBe(0);
    expect(replies).toHaveLength(4);
    expect(state.getPrState(ref.repo, 1)).toMatchObject({
      ignored_at: null,
      last_reviewed_sha: null,
      last_attempted_sha: null,
    });
    expect(state.listRuns()).toEqual([]);
  } finally {
    state.close();
  }
});

for (const mode of ["ack-only"] as const)
  test(`webhook question reaches ${mode} lane without inference`, async () => {
    const state = await StateDb.open(":memory:");
    const timestamp = new Date().toISOString();
    const key = { repo: ref.repo, pr: 1, comment_id: "123" };
    const replies: string[] = [];
    const provider = {
      prInfo: async () => ({ ...ref, state: "OPEN" }),
      getIssueComment: async () => ({
        id: "123",
        body: "@revu ask Why here?",
        author: { login: "human", type: "User" },
        author_association: "MEMBER",
        created_at: timestamp,
        updated_at: timestamp,
      }),
      listIssueComments: async () => [],
      listIssueCommentReactions: async () => [],
      addIssueCommentReaction: async () => ({ id: "5" }),
      deleteIssueCommentReaction: async () => "deleted",
      postIssueComment: async (_ref: unknown, body: string) => {
        replies.push(body);
        return checkedBotReply("999", body, timestamp);
      },
    } as unknown as VcsProvider;
    try {
      state.acquireServiceLease({ name: "webhook-worker", owner: "worker", now: timestamp });
      state.admitWebhookDelivery(
        {
          ...key,
          command: "question",
          actor: "human",
          delivery_id: "question-delivery",
          event: "issue_comment",
          body_digest: commandDigest("@revu ask Why here?"),
          created_at: timestamp,
          received_at: timestamp,
        },
        { status: "pending_ack" },
      );
      const context = {
        owner: "worker",
        signal: new AbortController().signal,
        owns: () => state.ownsWebhookWorker("worker"),
      };
      const ack = state.claimWebhookDelivery({
        delivery_id: "question-delivery",
        owner: "worker",
        lane: "ack",
        now: timestamp,
      });
      if (!ack) throw new Error("ack claim missing");
      await acknowledgeWebhook(
        { state, vcs: provider, maxCommandAgeHours: 24, expectedBotLogin: "revu[bot]" },
        ack,
        context,
      );
      expect(state.getWebhookDelivery("question-delivery")?.status).toBe("queued");
      expect(state.getPrCommand(key)).toBeNull();
      const execution = state.claimWebhookDelivery({
        delivery_id: "question-delivery",
        owner: "worker",
        lane: "execution",
        now: new Date().toISOString(),
      });
      if (!execution) throw new Error("execution claim missing");
      const config = ConfigSchema.parse({ repos: [{ path: ".", post: true }] });
      const repo = config.repos[0];
      if (!repo) throw new Error("repo missing");
      await executeWebhook(
        {
          mode,
          state,
          host: { config, repo, repoPath: ".", provider, state, expectedBotLogin: "revu[bot]" },
        },
        execution,
        context,
      );
      expect(state.getPrCommand(key)?.status).toBe("refused");
      expect(state.getPrCommand(key)?.reply).toContain(
        mode === "ack-only" ? "execution disabled (ack-only mode)" : "Question text unavailable",
      );
      expect(replies).toHaveLength(1);
      expect(state.listRuns()).toEqual([]);
    } finally {
      state.close();
    }
  });
