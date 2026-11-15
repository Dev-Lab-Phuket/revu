import { expect, test } from "bun:test";
import { commandDigest, parseCommand } from "../src/feedback/commands.ts";
import { type WebhookIntakeInput, decideWebhookIntake } from "../src/webhook/intake.ts";

type TestPayload = {
  action: string;
  repository: { full_name: string };
  installation?: { id: number } | undefined;
  issue: { number: number; pull_request?: object | undefined };
  comment: {
    id: number;
    user?: { login: string; type: string } | undefined;
    body: string;
    created_at: string;
    performed_via_github_app?: object;
  };
};
function input(): WebhookIntakeInput & { payload: TestPayload } {
  return {
    event: "issue_comment",
    deliveryId: "delivery-1",
    receivedAt: "2026-10-28T10:00:00Z",
    repositories: [{ repo: "owner/repo", installationId: 42, expectedBotLogin: "revu[bot]" }],
    payload: {
      action: "created",
      repository: { full_name: "owner/repo" },
      installation: { id: 42 },
      issue: { number: 12, pull_request: {} },
      comment: {
        id: 123,
        user: { login: "human", type: "User" },
        body: "@revu review",
        created_at: "2026-10-28T09:00:00Z",
      },
    },
  };
}
function changed(mutator: (payload: TestPayload, context: WebhookIntakeInput) => void) {
  const context = input();
  mutator(context.payload, context);
  return decideWebhookIntake(context);
}
for (const command of ["review", "ultrareview", "ignore", "fix"] as const)
  test(`accepts metadata-only ${command}`, () => {
    const result = changed((p) => {
      p.comment.body = `\n@ReVu ${command.toUpperCase()}\t\nadditional context`;
    });
    expect(result.kind).toBe("accepted");
    if (result.kind !== "accepted") throw new Error("not accepted");
    expect(result.delivery).toEqual({
      delivery_id: "delivery-1",
      event: "issue_comment",
      repo: "owner/repo",
      pr: 12,
      comment_id: "123",
      actor: "human",
      body_digest: commandDigest(`\n@ReVu ${command.toUpperCase()}\t\nadditional context`),
      command,
      created_at: "2026-10-28T09:00:00Z",
      received_at: "2026-10-28T10:00:00Z",
    });
    expect(JSON.stringify(result)).not.toContain("@ReVu");
  });
const rows: [string, (p: TestPayload, c: WebhookIntakeInput) => void][] = [
  [
    "unsupported event",
    (_, c) => {
      c.event = "pull_request";
    },
  ],
  [
    "review-thread comment",
    (_, c) => {
      c.event = "pull_request_review_comment";
    },
  ],
  [
    "edit",
    (p) => {
      p.action = "edited";
    },
  ],
  [
    "unknown deletion",
    (p) => {
      p.action = "deleted";
    },
  ],
  [
    "ordinary issue",
    (p) => {
      p.issue.pull_request = undefined;
    },
  ],
  [
    "unknown repo",
    (p) => {
      p.repository.full_name = "elsewhere/repo";
    },
  ],
  [
    "installation mismatch",
    (p) => {
      p.installation = { id: 43 };
    },
  ],
  [
    "missing installation",
    (p) => {
      p.installation = undefined;
    },
  ],
  [
    "missing cached installation",
    (_, c) => {
      c.repositories = [{ repo: "owner/repo", installationId: null }];
    },
  ],
  [
    "self",
    (p) => {
      p.comment.user = { login: "REVU[bot]", type: "User" };
    },
  ],
  [
    "marker authored",
    (p) => {
      p.comment.body += "\n<!-- revu:0123456789012345678901234567890123456789 -->";
    },
  ],
  [
    "bot",
    (p) => {
      p.comment.user = { login: "other", type: "Bot" };
    },
  ],
  [
    "performed via app",
    (p) => {
      p.comment.performed_via_github_app = { id: 7 };
    },
  ],
  [
    "unknown command",
    (p) => {
      p.comment.body = "@revu deploy";
    },
  ],
  [
    "near miss",
    (p) => {
      p.comment.body = "please @revu review";
    },
  ],
  [
    "arguments",
    (p) => {
      p.comment.body = "@revu review please";
    },
  ],
  [
    "oversized",
    (p) => {
      p.comment.body = `@revu review\n${"x".repeat(8192)}`;
    },
  ],
  [
    "invalid comment id",
    (p) => {
      p.comment.id = 1.2;
    },
  ],
  [
    "missing author",
    (p) => {
      p.comment.user = undefined;
    },
  ],
  [
    "bad timestamp",
    (p) => {
      p.comment.created_at = "bad";
    },
  ],
];
for (const [name, mutate] of rows)
  test(`ignores ${name}`, () => {
    expect(changed(mutate)).toEqual({ kind: "ignored" });
  });
test("ping is distinct and malformed payloads cannot throw", () => {
  expect(decideWebhookIntake({ ...input(), event: "ping", payload: null })).toEqual({ kind: "ping" });
  for (const payload of [null, [], 42, "text", {}, { comment: null }])
    expect(decideWebhookIntake({ ...input(), payload })).toEqual({ kind: "ignored" });
});
test("known deletion only requests scoped cancellation; edits never start work", () => {
  const c = input();
  c.knownComments = [{ repo: "owner/repo", pr: 12, comment_id: "123" }];
  c.payload.action = "deleted";
  expect(decideWebhookIntake(c)).toEqual({ kind: "cancel", repo: "owner/repo", pr: 12, comment_id: "123" });
  c.knownComments = [{ repo: "owner/repo", pr: 13, comment_id: "123" }];
  expect(decideWebhookIntake(c)).toEqual({ kind: "ignored" });
  c.payload.action = "edited";
  expect(decideWebhookIntake(c)).toEqual({ kind: "ignored" });
});
for (const [body, expected] of [
  ["\r\n@REVU review\t\r\ncontext", "review"],
  ["@revu fix", "fix"],
  ["hello\n@revu review", undefined],
  [" @revu review", undefined],
  ["@revu review now", undefined],
  ["@revu reviews", undefined],
  ["@revu\nreview", undefined],
  ["", undefined],
  [`@revu review\n${"a".repeat(8192 - 13)}`, "review"],
  [`@revu review\n${"é".repeat(4096)}`, undefined],
] as const)
  test(`existing parser contract ${JSON.stringify(body.slice(0, 30))}`, () => {
    expect(parseCommand(body)?.command).toBe(expected);
  });
