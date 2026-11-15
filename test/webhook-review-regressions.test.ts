import type { Database } from "bun:sqlite";
import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { deliverCommand } from "../src/feedback/command-delivery.ts";
import { processPrCommand, processPrCommands } from "../src/feedback/command-executor.ts";
import { buildCommandHost } from "../src/feedback/command-host.ts";
import { addCommandEyes, removeCommandEyes } from "../src/feedback/command-reactions.ts";
import { SubscriptionAdmissionDeferredError } from "../src/runner/codex-route.ts";
import { executeWebhook } from "../src/webhook/execution.ts";
import { webhookClaimFence } from "../src/webhook/lifecycle.ts";
import { WEBHOOK_FINISHED_STATUSES } from "../src/webhook/types.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

const resources: Awaited<ReturnType<typeof serviceFixture>>[] = [];
afterEach(() => {
  for (const f of resources.splice(0)) f.state.close();
  setSystemTime();
});
async function fixture() {
  const f = await serviceFixture();
  resources.push(f);
  setSystemTime(f.clock.now());
  const opts = {
    post: true,
    ref: f.pr,
    state: f.state,
    vcs: f.provider,
    expectedBotLogin: "revu[bot]",
    now: () => f.clock.now(),
    acquireReviewLease: () => true,
    review: async () => {
      f.effects.push("review");
      return { posted: false };
    },
  };
  const context = {
    owner: "worker",
    signal: new AbortController().signal,
    owns: () => f.state.ownsWebhookWorker("worker"),
  };
  const enqueue = (id = "123", created = f.at, command: "review" | "fix" = "review") => {
    f.state.admitWebhookDelivery(
      {
        ...f.key,
        comment_id: id,
        delivery_id: id,
        event: "issue_comment",
        actor: "owner",
        command,
        body_digest: "c".repeat(64),
        created_at: created,
        received_at: f.at,
      },
      { status: "pending_ack" },
    );
    expect(
      f.state.claimWebhookDelivery({ delivery_id: id, owner: "worker", lane: "ack", now: f.at }),
    ).toBeTruthy();
    f.state.recordWebhookHead({
      ...webhookClaimFence(f.state.getWebhookDelivery(id)),
      delivery_id: id,
      owner: "worker",
      head: f.pr.head_sha,
    });
    expect(
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(f.state.getWebhookDelivery(id)),
        delivery_id: id,
        owner: "worker",
        status: "queued",
        now: f.at,
      }),
    ).toBe(true);
  };
  const claim = (id = "123") => {
    const d = f.state.claimWebhookDelivery({
      delivery_id: id,
      owner: "worker",
      lane: "execution",
      now: new Date(f.clock.now()).toISOString(),
    });
    if (!d) throw new Error("missing claim");
    return d;
  };
  const repo = f.config.repos[0];
  if (!repo) throw new Error("missing repository");
  const host = {
    config: f.config,
    repo,
    repoPath: ".",
    provider: f.provider,
    state: f.state,
    expectedBotLogin: "revu[bot]",
    deps: {
      runner: f.runner,
      review: async (input: Parameters<NonNullable<import("../src/cli/poll.ts").PollDeps["review"]>>[0]) => {
        await boundRunner(input).run({ agent: "reviewer", prompt: "", cwd: "." });
        return { exitCode: 0, posted: true, text: "", findings: 0, inline: 0, overflow: 0 };
      },
    },
  };
  return { ...f, opts, context, enqueue, claim, host };
}
function boundRunner(input: Parameters<NonNullable<import("../src/cli/poll.ts").PollDeps["review"]>>[0]) {
  if (!input.wrapRunner || !input.runner) throw new Error("missing bound runner");
  return input.wrapRunner(input.runner, "a".repeat(40));
}
function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test("cleanup cannot use an absence snapshot taken before the last POST settles", async () => {
  const f = await fixture();
  f.state.recordPrCommandReactionIntent({ ...f.key, content: "eyes" });
  f.state.acquireCommandEffects({ ...f.key, owner: "old", at: f.at });
  const attempt = f.state.beginEyesAttempt({ ...f.key, owner: "old", at: f.at });
  f.state.releaseCommandEffects({ ...f.key, owner: "old" });
  f.enqueue();
  f.claim();
  f.state.transitionWebhookDelivery({
    ...webhookClaimFence(f.state.getWebhookDelivery("123")),
    delivery_id: "123",
    owner: "worker",
    status: "cancelled",
    now: f.at,
  });
  const listed = gate<void>();
  const response = gate<[]>();
  f.provider.listIssueCommentReactions = async () => {
    listed.resolve();
    return response.promise;
  };
  const cleanup = removeCommandEyes(f.opts, "123", f.context.owns);
  await listed.promise;
  f.state.settleEyesAttempt({ id: attempt, at: f.at, outcome: "success" });
  response.resolve([]);
  expect(await cleanup).toBe(false);
  expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.removed_at).toBeNull();
});

test("gh HTTP 429 no-write rejection settles eyes attempt and permits scheduled retry", async () => {
  const f = await fixture();
  const add = f.provider.addIssueCommentReaction;
  if (!add) throw new Error("missing reaction provider");
  f.provider.addIssueCommentReaction = async () => {
    throw new Error("gh api failed: HTTP 429: Too Many Requests");
  };
  await addCommandEyes(f.opts, "123", () => true);
  expect(f.state.hasUnresolvedEyes(f.key)).toBe(false);
  await f.clock.advance(60_000);
  setSystemTime(f.clock.now());
  f.provider.addIssueCommentReaction = add;
  await addCommandEyes(f.opts, "123", () => true);
  expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.added_at).toBeTruthy();
});

test("permanent terminal ack failure remains stuck and undiscoverable for automatic retry", async () => {
  const f = await fixture();
  f.state.claimPrCommand({
    ...f.key,
    command: "ignore",
    actor: "owner",
    target_head: f.pr.head_sha,
    body_digest: "c".repeat(64),
    created_at: f.at,
    claim_token: "receipt",
  });
  f.state.finishPrCommand({ ...f.key, claim_token: "receipt", status: "completed", reply: "done" });
  f.state.markPrCommandReplyPosted(f.key);
  f.provider.addIssueCommentReaction = async () => {
    throw Object.assign(new Error("forbidden"), { status: 403 });
  };
  await deliverCommand(f.opts, "123");
  expect(f.state.getPrCommand(f.key)?.stuck_at).toBeTruthy();
  expect(f.state.getPrCommand(f.key)?.next_delivery_at).toBeNull();
  expect(f.state.listCommandMaintenancePrs({ at: f.at, staleBefore: f.at })).toEqual([]);
});

test("every Runner call fences service ownership, not only the first dispatch", async () => {
  const f = await fixture();
  let owned = true;
  const host = buildCommandHost({
    ...f.host,
    pr: f.pr,
    ownsCommand: () => owned,
    deps: {
      runner: f.runner,
      review: async (input) => {
        const runner = boundRunner(input);
        await runner.run({ agent: "reviewer", prompt: "", cwd: "." });
        owned = false;
        await expect(runner.run({ agent: "reviewer", prompt: "", cwd: "." })).rejects.toThrow(
          "Command ownership lost",
        );
        return { exitCode: 0, posted: false, text: "", findings: 0, inline: 0, overflow: 0 };
      },
    },
  });
  try {
    await host.process(f.comment);
  } finally {
    host.release();
  }
  expect(f.effects.filter((e) => e === "run")).toHaveLength(1);
});

for (const viaCutoff of [false, true]) {
  test(`poll cannot overtake an older acknowledged future-deferred webhook (${viaCutoff ? "poll cutoff" : "single executor"})`, async () => {
    const f = await fixture();
    f.enqueue("100", new Date(Date.parse(f.at) - 1000).toISOString());
    f.claim("100");
    f.state.transitionWebhookDelivery({
      ...webhookClaimFence(f.state.getWebhookDelivery("100")),
      delivery_id: "100",
      owner: "worker",
      status: "deferred",
      phase: "execution",
      now: f.at,
    });
    if (viaCutoff)
      f.state.initializeCommandCutoff({
        repo: f.pr.repo,
        number: f.pr.number,
        since: f.at,
        since_id: "100",
        after_id: "100",
      });
    if (viaCutoff) {
      f.comment.updated_at = new Date(Date.parse(f.at) + 1).toISOString();
      f.provider.listIssueComments = async () => [f.comment];
      await processPrCommands(f.opts);
    } else await processPrCommand(f.opts, f.comment);
    expect(f.effects).not.toContain("review");
    expect(f.state.getPrCommand(f.key)?.reply).toContain("already queued (comment #100)");
  });
}

test.each(["preparation", "planned-run guard", "cost guard", "snapshot", "admission"] as const)(
  "undispatched %s failure never commits a waiting command's arbitration",
  async (failure) => {
    const f = await fixture();
    f.enqueue();
    const winner = f.claim();
    f.enqueue("200");
    f.host.deps.review = async () => {
      if (failure === "admission")
        throw new SubscriptionAdmissionDeferredError({
          classification: "known",
          resetsAt: Date.now() + 3600000,
        });
      throw new Error(failure);
    };
    await executeWebhook(
      { mode: "execute", state: f.state, host: f.host, now: () => f.clock.now() },
      winner,
      f.context,
    );
    expect(f.state.getWebhookDelivery("123")?.dispatched_at).toBeNull();
    if (failure === "admission") {
      expect(f.state.getPrCommand(f.key)).toBeNull();
      // Deferral remains a provisional queued blocker until it retires.
      f.state.cancelQueuedWebhookDeliveries(f.key);
    } else expect(f.state.getPrCommand(f.key)?.status).toBe("failed");
    expect(f.state.commandSpendBlocker({ ...f.key, comment_id: "200" })).toBeNull();
  },
);

test.each(["preparation", "runner", "review-post"] as const)(
  "poll commits arbitration only at %s dispatch",
  async (effect) => {
    const f = await fixture();
    f.enqueue("200");
    const host = buildCommandHost({
      ...f.host,
      pr: f.pr,
      deps: {
        runner: f.runner,
        review: async (input) => {
          if (effect === "preparation") throw new Error("snapshot preparation failed");
          if (effect === "runner") await boundRunner(input).run({ agent: "reviewer", prompt: "", cwd: "." });
          else input.onBeforeReviewPost?.("a".repeat(40));
          expect(f.state.getPrCommand(f.key)?.dispatched_at).toBeTruthy();
          return { exitCode: 0, posted: false, text: "", findings: 0, inline: 0, overflow: 0 };
        },
      },
    });
    try {
      await host.process(f.comment);
    } finally {
      host.release();
    }
    expect(f.state.getPrCommand(f.key)?.dispatched_at !== null).toBe(effect !== "preparation");
    expect(f.state.commandSpendBlocker({ ...f.key, comment_id: "200" })).toBe(
      effect === "preparation" ? null : "123",
    );
  },
);

test("running winner clears a stale provisional blocker before a late older contender arrives", async () => {
  const f = await fixture();
  f.enqueue("100", new Date(Date.parse(f.at) - 1000).toISOString());
  f.enqueue();
  expect(f.state.getWebhookDelivery("123")?.spend_blocked_by).toBe("100");
  f.claim("100");
  expect(
    f.state.transitionWebhookDelivery({
      ...webhookClaimFence(f.state.getWebhookDelivery("100")),
      delivery_id: "100",
      owner: "worker",
      status: "cancelled",
      now: f.at,
    }),
  ).toBe(true);
  f.claim();
  expect(f.state.getWebhookDelivery("123")?.spend_blocked_by).toBeNull();
  f.enqueue("50", new Date(Date.parse(f.at) - 2000).toISOString());
  expect(f.state.firstWebhookSpend(f.key)?.comment_id).toBe("123");
  expect(f.state.commandSpendBlocker({ ...f.key, comment_id: "50" })).toBe("123");
  expect(f.state.commandSpendBlocker(f.key)).toBeNull();
  expect(
    f.state.claimWebhookPrCommand({
      ...webhookClaimFence(f.state.getWebhookDelivery("123")),
      ...f.key,
      delivery_id: "123",
      owner: "worker",
      command: "review",
      actor: "owner",
      target_head: f.pr.head_sha,
      body_digest: "c".repeat(64),
      created_at: f.at,
      claim_token: "winner",
    }),
  ).toBe(true);
  expect(
    f.state.markWebhookDispatched({
      prepared_head: "a".repeat(40),
      ...webhookClaimFence(f.state.getWebhookDelivery("123")),
      delivery_id: "123",
      owner: "worker",
      now: f.at,
    }),
  ).toBe(true);
  expect(
    f.state.finishPrCommand({ ...f.key, claim_token: "winner", status: "completed", reply: "done" }),
  ).toBe(true);
  expect(f.state.commandSpendBlocker({ ...f.key, comment_id: "50" })).toBe("123");
});

test("provisional queued blocker disappears after its undispatched terminal refusal", async () => {
  const f = await fixture();
  f.enqueue("100", new Date(Date.parse(f.at) - 1000).toISOString());
  f.enqueue();
  expect(f.state.getWebhookDelivery("123")?.spend_blocked_by).toBe("100");
  f.state.claimPrCommand({
    ...f.key,
    comment_id: "100",
    command: "review",
    actor: "owner",
    target_head: f.pr.head_sha,
    body_digest: "c".repeat(64),
    created_at: f.at,
    claim_token: "receipt",
  });
  f.state.finishPrCommand({
    ...f.key,
    comment_id: "100",
    claim_token: "receipt",
    status: "refused",
    reply: "budget unavailable",
  });
  const older = f.claim("100");
  await executeWebhook(
    { mode: "execute", state: f.state, host: f.host, now: () => f.clock.now() },
    older,
    f.context,
  );
  await executeWebhook(
    { mode: "execute", state: f.state, host: f.host, now: () => f.clock.now() },
    f.claim(),
    f.context,
  );
  expect(f.effects.filter((e) => e === "run")).toHaveLength(1);
});

for (const refusal of ["closed", "deadline", "blocked"] as const) {
  test(`fresh rejected trust silently retires before ${refusal} refusal`, async () => {
    const f = await fixture();
    if (refusal === "blocked") f.enqueue("100", new Date(Date.parse(f.at) - 1000).toISOString());
    f.enqueue();
    if (refusal === "blocked") {
      f.claim("100");
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(f.state.getWebhookDelivery("100")),
        delivery_id: "100",
        owner: "worker",
        status: "deferred",
        phase: "execution",
        now: f.at,
      });
    }
    const d = f.claim();
    f.comment.author_association = "NONE";
    f.provider.collaboratorPermission = async () => "read";
    if (refusal === "closed") f.pr.state = "CLOSED";
    if (refusal === "deadline") {
      await f.clock.advance(86_400_000);
      setSystemTime(f.clock.now());
    }
    await executeWebhook(
      { mode: "execute", state: f.state, host: f.host, now: () => f.clock.now() },
      d,
      f.context,
    );
    expect(f.state.getWebhookDelivery("123")?.status).toBe("untrusted");
    expect(f.state.getPrCommand(f.key)).toBeNull();
    expect(f.effects).not.toContain("reply");
    expect(f.effects).not.toContain("confused");
  });
}

test("deadline is enforced at first Runner dispatch after preparation", async () => {
  const f = await fixture();
  f.enqueue();
  const d = f.claim();
  await f.clock.advance(86_399_999);
  setSystemTime(f.clock.now());
  f.host.deps.review = async (input) => {
    await f.clock.advance(2);
    setSystemTime(f.clock.now());
    await boundRunner(input).run({ agent: "reviewer", prompt: "", cwd: "." });
    return { exitCode: 0, posted: true, text: "", findings: 0, inline: 0, overflow: 0 };
  };
  await executeWebhook(
    { mode: "execute", state: f.state, host: f.host, now: () => f.clock.now() },
    d,
    f.context,
  );
  expect(f.effects).not.toContain("run");
  expect(f.state.getPrCommand(f.key)?.status).toBe("failed");
  expect(f.state.getPrCommand(f.key)?.reply).toContain("Could not start within 24h");
});

function promptThreads(f: Awaited<ReturnType<typeof fixture>>) {
  spyOn(f.state, "listOpenFindings").mockReturnValue([
    { fingerprint: "fp", comment_id: "42", rule_id: null, severity: "high", file: "a.ts", line: 1 },
  ] as ReturnType<typeof f.state.listOpenFindings>);
  return {
    status: "ok" as const,
    notes: [],
    threads: [
      {
        id: "thread",
        fingerprint: "fp",
        resolved: false,
        file: "a.ts",
        line: 1,
        comments: [
          {
            id: "42",
            body: "Repair this bug",
            author: "revu[bot]",
            author_is_bot: true,
            created_at: f.at,
            path: "a.ts",
            original_line: 1,
            original_commit_id: f.pr.head_sha,
          },
        ],
      },
    ],
  };
}

test("prompt publication rechecks the deadline after listThreads", async () => {
  const f = await fixture();
  f.comment.body = "@revu fix";
  f.enqueue("123", f.at, "fix");
  const d = f.claim();
  await f.clock.advance(86_399_999);
  setSystemTime(f.clock.now());
  const threads = promptThreads(f);
  f.provider.listThreads = async () => {
    await f.clock.advance(2);
    setSystemTime(f.clock.now());
    return threads;
  };
  await executeWebhook(
    { mode: "execute", state: f.state, host: f.host, now: () => f.clock.now() },
    d,
    f.context,
  );
  expect(f.state.getPrCommand(f.key)).toMatchObject({ status: "failed", dispatched_at: null });
  expect(f.state.getPrCommand(f.key)?.reply).toContain("Could not start within 24h");
  expect(f.state.getWebhookDelivery("123")).toMatchObject({ status: "done", dispatched_at: null });
  const replies = await f.provider.listIssueComments?.(f.pr);
  expect(replies).toHaveLength(1);
  expect(replies?.[0]?.body).not.toContain("Repair this bug");
  expect(f.effects).not.toContain("run");
});

for (const historyStatus of [null, ...WEBHOOK_FINISHED_STATUSES]) {
  test(`receipt-only poll prompt rejects preparation crossing start deadline (${historyStatus ?? "no W"})`, async () => {
    const f = await fixture();
    f.comment.body = "@revu fix";
    if (historyStatus) {
      f.enqueue("123", f.at, "fix");
      const raw = (f.state as unknown as { db: Database }).db;
      raw.run(
        `UPDATE webhook_deliveries SET status = ?, retry_phase = 'cleanup',
        dispatched_at = ?, created_at = ?, updated_at = ? WHERE delivery_id = '123'`,
        [historyStatus, f.at, new Date(Date.parse(f.at) + 86_400_000).toISOString(), f.at],
      );
    }
    const history = f.state.getCommandWebhook(f.key);
    await f.clock.advance(86_340_000);
    setSystemTime(f.clock.now());
    const threads = promptThreads(f);
    f.provider.listThreads = async () => {
      expect(f.state.getPrCommand(f.key)).toMatchObject({ status: "claimed", dispatched_at: null });
      await f.clock.advance(60_000);
      setSystemTime(f.clock.now());
      return threads;
    };
    const host = buildCommandHost({ ...f.host, pr: f.pr, promptOnlyFix: true, now: f.clock.now });
    try {
      await host.process(f.comment);
      expect(f.state.getPrCommand(f.key)).toMatchObject({ status: "failed", dispatched_at: null });
      expect(f.state.getPrCommand(f.key)?.reply).toContain("Could not start within 24h");
      const replies = await f.provider.listIssueComments?.(f.pr);
      expect(replies).toHaveLength(1);
      expect(replies?.[0]?.body).not.toContain("Repair this bug");
      expect(f.state.getCommandWebhook(f.key)).toEqual(history);
      expect(f.effects).not.toContain("run");
    } finally {
      host.release();
    }
  });
}

test.each([false, true])("prompt publication records dispatch before reply (crash=%s)", async (crash) => {
  const f = await fixture();
  f.comment.body = "@revu fix";
  f.enqueue("123", f.at, "fix");
  const d = f.claim();
  let reads = 0;
  const threads = promptThreads(f);
  f.provider.listThreads = async () => {
    reads++;
    return threads;
  };
  const post = f.provider.postIssueComment;
  if (!post) throw new Error("missing post");
  let attempts = 0;
  f.provider.postIssueComment = async (ref, body) => {
    expect(f.state.getPrCommand(f.key)?.dispatched_at).toBeTruthy();
    expect(f.state.getWebhookDelivery("123")?.dispatched_at).toBeTruthy();
    expect(f.state.getPrCommand(f.key)?.status).toBe("completed");
    if (crash && attempts++ === 0) throw new Error("process died before reply POST");
    return post(ref, body);
  };
  const spend = spyOn(f.state, "commitCommandSpend");
  await executeWebhook(
    { mode: "execute", state: f.state, host: f.host, now: () => f.clock.now() },
    d,
    f.context,
  );
  expect(f.state.getPrCommand(f.key)?.dispatched_at).toBeTruthy();
  expect(f.state.getWebhookDelivery("123")?.dispatched_at).toBeTruthy();
  if (crash) {
    expect(attempts).toBe(1);
    expect(f.state.getPrCommand(f.key)?.reply_posted_at).toBeNull();
    await f.clock.advance(60_001);
    setSystemTime(f.clock.now());
    await deliverCommand(f.opts, "123");
  }
  expect(f.state.getPrCommand(f.key)?.reply_posted_at).toBeTruthy();
  const replies = await f.provider.listIssueComments?.(f.pr);
  expect(replies).toHaveLength(1);
  expect(replies?.[0]?.body).toContain("Repair this bug");
  expect(reads).toBe(1);
  expect(spend).not.toHaveBeenCalled();
  spend.mockRestore();
  expect(f.effects).not.toContain("run");
});

test.each([false, true])("poll prompt publication dispatch CAS rejects=%s", async (reject) => {
  const f = await fixture();
  f.comment.body = "@revu fix";
  f.provider.listThreads = async () => promptThreads(f);
  const dispatch = spyOn(f.state, "markPrCommandDispatched");
  if (reject) dispatch.mockReturnValue(false);
  const host = buildCommandHost({ ...f.host, pr: f.pr, promptOnlyFix: true, now: () => f.clock.now() });
  const result = await host.process(f.comment);
  expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ effect: "prompt-publication" }));
  if (reject) {
    expect(result.dispatch).toBe("deferred");
    expect(f.effects).not.toContain("reply");
    expect(f.state.getPrCommand(f.key)?.reply).toBeNull();
  } else {
    expect(f.state.getPrCommand(f.key)?.dispatched_at).toBeTruthy();
    expect(f.effects).toContain("reply");
  }
  dispatch.mockRestore();
});

test.each(["review-post", "runner"] as const)(
  "crash after first %s cannot replay on takeover",
  async (effect) => {
    const f = await fixture();
    f.enqueue();
    f.claim();
    expect(
      f.state.claimWebhookPrCommand({
        ...webhookClaimFence(f.state.getWebhookDelivery("123")),
        ...f.key,
        delivery_id: "123",
        owner: "worker",
        command: "review",
        actor: "owner",
        target_head: f.pr.head_sha,
        body_digest: "c".repeat(64),
        created_at: f.at,
        claim_token: "crash-token",
      }),
    ).toBe(true);
    let posts = 0;
    f.provider.postReview = async () => {
      posts++;
      // GitHub accepted, but the process dies before local posted-review evidence.
      throw new Error("crash after accepted POST");
    };
    const host = buildCommandHost({
      ...f.host,
      pr: f.pr,
      ownsCommand: f.context.owns,
      onDispatch: (boundary) => {
        expect(
          f.state.markWebhookDispatched({
            prepared_head: "a".repeat(40),
            ...webhookClaimFence(f.state.getWebhookDelivery("123")),
            delivery_id: "123",
            owner: "worker",
            now: f.at,
            effect: boundary,
          }),
        ).toBe(true);
      },
      deps: {
        runner: f.runner,
        review: async (input) => {
          if (effect === "runner") await boundRunner(input).run({ agent: "reviewer", prompt: "", cwd: "." });
          input.onBeforeReviewPost?.("a".repeat(40));
          await f.provider.postReview(f.pr, {
            commitId: f.pr.head_sha,
            event: "COMMENT",
            comments: [],
            summaryMarkdown: "Skipped review",
          });
          throw new Error("unreachable");
        },
      },
    });
    try {
      expect(await host.opts.acquireReviewLease()).toBe(true);
      const token = f.state.getPrCommand(f.key)?.claim_token;
      if (!token) throw new Error("missing execution claim");
      host.opts.onClaim?.(token, f.key.comment_id);
      await expect(host.opts.review({ profile: "standard", full: true, automatic: false })).rejects.toThrow(
        "crash after accepted POST",
      );
      expect(posts).toBe(1);
      expect(f.state.getWebhookDelivery("123")?.dispatched_at).toBe(f.at);
      f.state.releaseServiceLease({ name: "webhook-worker", owner: "worker" });
      expect(f.state.acquireServiceLease({ name: "webhook-worker", owner: "replacement", now: f.at })).toBe(
        true,
      );
      expect(f.state.recoverWebhookDeliveries({ owner: "replacement", now: f.at })).toBe(1);
      expect(f.state.getPrCommand(f.key)?.status).toBe("failed");
      expect(f.state.getWebhookDelivery("123")?.retry_phase).toBe("cleanup");
      expect(f.state.getWebhookDelivery("123")?.dispatched_at).toBe(f.at);
      await f.clock.advance(60_000);
      setSystemTime(f.clock.now());
      const resumed = f.state.claimWebhookDelivery({
        delivery_id: "123",
        owner: "replacement",
        lane: "execution",
        now: new Date(f.clock.now()).toISOString(),
      });
      if (!resumed) throw new Error("missing cleanup claim");
      await executeWebhook(
        { mode: "execute", state: f.state, host: f.host, now: () => f.clock.now() },
        resumed,
        { ...f.context, owner: "replacement", owns: () => f.state.ownsWebhookWorker("replacement") },
      );
      expect(f.state.getPrCommand(f.key)?.status).toBe("failed");
      expect(f.state.getWebhookDelivery("123")?.status).toBe("done");
      expect(f.effects.filter((e) => e === "run")).toHaveLength(effect === "runner" ? 1 : 0);
      expect(posts).toBe(1);
    } finally {
      host.release();
    }
  },
);

test("review POST dispatch CAS requires the bound receipt and rolls back with arbitration", async () => {
  const f = await fixture();
  f.enqueue();
  f.claim();
  expect(
    f.state.claimWebhookPrCommand({
      ...webhookClaimFence(f.state.getWebhookDelivery("123")),
      ...f.key,
      delivery_id: "123",
      owner: "worker",
      command: "review",
      actor: "owner",
      target_head: f.pr.head_sha,
      body_digest: "c".repeat(64),
      created_at: f.at,
      claim_token: "dispatch-token",
    }),
  ).toBe(true);
  f.enqueue("200");
  const dispatch = () =>
    f.state.markWebhookDispatched({
      prepared_head: "a".repeat(40),
      ...webhookClaimFence(f.state.getWebhookDelivery("123")),
      delivery_id: "123",
      owner: "worker",
      now: f.at,
      effect: "review-post",
    });
  expect(
    f.state.bindWebhookCommandClaim({
      ...webhookClaimFence(f.state.getWebhookDelivery("123")),
      delivery_id: "123",
      owner: "worker",
      token: "wrong-token",
    }),
  ).toBe(false);
  // A mismatched token cannot replace this generation's immutable receipt binding.
  expect(
    f.state.markWebhookDispatched({
      ...webhookClaimFence(f.state.getWebhookDelivery("123")),
      delivery_id: "123",
      owner: "stale",
      now: f.at,
      prepared_head: "a".repeat(40),
      effect: "review-post",
    }),
  ).toBe(false);
  expect(f.state.getWebhookDelivery("123")?.dispatched_at).toBeNull();
  expect(
    f.state.bindWebhookCommandClaim({
      ...webhookClaimFence(f.state.getWebhookDelivery("123")),
      delivery_id: "123",
      owner: "worker",
      token: "dispatch-token",
    }),
  ).toBe(true);
  const fault = spyOn(f.state, "commitCommandSpend").mockImplementationOnce(() => {
    throw new Error("arbitration persistence failed");
  });
  try {
    expect(dispatch).toThrow("arbitration persistence failed");
    expect(f.state.getWebhookDelivery("123")?.dispatched_at).toBeNull();
    expect(f.state.getPrCommand(f.key)?.dispatched_at).toBeNull();
    expect(f.state.getPrCommand(f.key)?.status).toBe("claimed");
  } finally {
    fault.mockRestore();
  }
  expect(dispatch()).toBe(true);
  expect(f.state.getPrCommand(f.key)?.dispatched_at).toBe(f.at);
  expect(
    f.state.finishPrCommand({
      ...f.key,
      claim_token: f.state.getPrCommand(f.key)?.claim_token ?? "missing",
      status: "completed",
      reply: "done",
    }),
  ).toBe(true);
  expect(f.state.commandSpendBlocker({ ...f.key, comment_id: "200" })).toBe("123");
  expect(f.state.getWebhookDelivery("123")?.dispatched_at).toBe(f.at);
});

test("post-ack comment outage cannot defer past the fixed start deadline", async () => {
  const f = await fixture();
  f.enqueue();
  const d = f.claim();
  await f.clock.advance(86_400_000);
  setSystemTime(f.clock.now());
  f.provider.getIssueComment = async () => {
    throw new Error("offline");
  };
  await executeWebhook(
    { mode: "execute", state: f.state, host: f.host, now: () => f.clock.now() },
    d,
    f.context,
  );
  expect(f.state.getPrCommand(f.key)?.status).toBe("failed");
  expect(f.state.getWebhookDelivery("123")?.status).toBe("done");
});
