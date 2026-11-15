import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { buildCommandHost } from "../src/cli/command-host.ts";
import { addCommandEyes, removeCommandEyes } from "../src/feedback/command-reactions.ts";
import { DISPATCH_ATTEMPT_TABLE, webhookClaimFence } from "../src/webhook/lifecycle.ts";
import { retireWebhookCommand } from "../src/webhook/retirement.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

afterEach(() => setSystemTime());

for (const command of Object.keys(DISPATCH_ATTEMPT_TABLE) as (keyof typeof DISPATCH_ATTEMPT_TABLE)[])
  for (const lane of ["poll", "webhook"] as const)
    test(`${lane} ${command} dispatch atomically records attempt according to lifecycle table`, async () => {
      const recordsAttempt = DISPATCH_ATTEMPT_TABLE[command];
      const f = await serviceFixture();
      const original = "b".repeat(40);
      f.state.claimReviewAttempt({ repo: f.pr.repo, number: 1, head_sha: original, exclusive: false });
      const claim = {
        ...f.key,
        command,
        actor: "owner",
        target_head: f.pr.head_sha,
        body_digest: "c".repeat(64),
        created_at: f.at,
        claim_token: "attempt-test",
      };
      const preparedHead = "c".repeat(40);
      let dispatch: (now: string, head?: string) => boolean;
      if (lane === "webhook") {
        f.state.admitWebhookDelivery(
          { ...claim, delivery_id: "d", event: "issue_comment", received_at: f.at },
          { status: "pending_ack" },
        );
        expect(
          f.state.claimWebhookDelivery({ delivery_id: "d", lane: "ack", owner: "worker", now: f.at }),
        ).not.toBeNull();
        f.state.transitionWebhookDelivery({
          ...webhookClaimFence(f.state.getWebhookDelivery("d")),
          delivery_id: "d",
          owner: "worker",
          status: "queued",
          now: f.at,
        });
        expect(
          f.state.claimWebhookDelivery({ delivery_id: "d", lane: "execution", owner: "worker", now: f.at }),
        ).not.toBeNull();
        const fence = webhookClaimFence(f.state.getWebhookDelivery("d"));
        expect(f.state.claimWebhookPrCommand({ ...claim, ...fence, delivery_id: "d", owner: "worker" })).toBe(
          true,
        );
        dispatch = (now, head) =>
          f.state.markWebhookDispatched({
            ...(head ? { prepared_head: head } : {}),
            ...fence,
            delivery_id: "d",
            owner: "worker",
            now,
          });
      } else {
        expect(f.state.claimPrCommand(claim)).toBe(true);
        dispatch = (now, head) =>
          f.state.markPrCommandDispatched({ ...(head ? { prepared_head: head } : {}), ...claim, now });
      }
      const attempt = spyOn(f.state, "claimReviewAttempt");
      try {
        // Rollback includes W/C dispatch, spend arbitration and the old marker.
        expect(() => dispatch(new Date(Date.parse(f.at) + 24 * 60 * 60_000).toISOString())).toThrow(
          "Could not start within 24h",
        );
        expect(f.state.getPrState(f.pr.repo, 1)?.last_attempted_sha).toBe(original);
        expect(attempt).not.toHaveBeenCalled();
        if (recordsAttempt) {
          for (const head of [undefined, "invalid"]) {
            expect(() => dispatch(f.at, head)).toThrow("Review dispatch requires the prepared head SHA");
            expect(f.state.getPrCommand(f.key)?.dispatched_at).toBeNull();
            if (lane === "webhook") expect(f.state.getWebhookDelivery("d")?.dispatched_at).toBeNull();
            expect(f.state.getPrState(f.pr.repo, 1)?.last_attempted_sha).toBe(original);
          }
          attempt.mockReturnValueOnce(false);
          expect(() => dispatch(f.at, preparedHead)).toThrow("Review attempt persistence rejected");
          expect(f.state.getPrCommand(f.key)?.dispatched_at).toBeNull();
          if (lane === "webhook") expect(f.state.getWebhookDelivery("d")?.dispatched_at).toBeNull();
          expect(f.state.getPrState(f.pr.repo, 1)?.last_attempted_sha).toBe(original);
          attempt.mockClear();
        }
        expect(dispatch(f.at, preparedHead)).toBe(true);
        expect(dispatch(f.at, "d".repeat(40))).toBe(true);
        expect(f.state.getPrState(f.pr.repo, 1)?.last_attempted_sha).toBe(
          recordsAttempt ? preparedHead : original,
        );
        expect(attempt).toHaveBeenCalledTimes(recordsAttempt ? 1 : 0);
      } finally {
        attempt.mockRestore();
        f.state.close();
      }
    });

test("silent retirement refreshes DELETE due time after a slow reaction listing", async () => {
  const f = await serviceFixture();
  f.enqueue();
  const delivery = f.state.claimWebhookDelivery({
    delivery_id: "d",
    lane: "ack",
    owner: "worker",
    now: f.at,
  });
  if (!delivery) throw new Error("missing claim");
  f.state.recordPrCommandReactionIntent({ ...f.key, content: "eyes" });
  f.provider.listIssueCommentReactions = async () => {
    await f.clock.advance(90_000);
    return [{ id: "4", user: { login: "revu[bot]" } }];
  };
  let due: string | null | undefined;
  f.provider.deleteIssueCommentReaction = async () => {
    due = f.state.getCommandEffect({ ...f.key, effect: "eyes-delete" })?.next_at;
    throw new Error("transient DELETE failure");
  };
  try {
    await retireWebhookCommand(
      { state: f.state, vcs: f.provider, expectedBotLogin: "revu[bot]", now: f.clock.now },
      delivery,
      { owner: "worker", owns: () => true, signal: new AbortController().signal },
      "cancelled",
      f.clock.now(),
    );
    expect(due).toBe(new Date(f.clock.now() + 60_000).toISOString());
    expect(f.state.getCommandEffect({ ...f.key, effect: "eyes-delete" })?.next_at).toBe(due);
  } finally {
    f.state.close();
  }
});

for (const found of [false, true])
  test(`silent cleanup yields to a receipt created during listing (reaction=${found})`, async () => {
    const f = await serviceFixture();
    f.enqueue();
    f.state.recordPrCommandReactionIntent({ ...f.key, content: "eyes" });
    f.state.cancelQueuedWebhookDeliveries({ ...f.key, now: f.at });
    const claims: boolean[] = [];
    f.provider.listIssueCommentReactions = async () => {
      claims.push(
        f.state.claimPrCommand({
          ...f.key,
          command: "review",
          actor: "owner",
          target_head: f.pr.head_sha,
          body_digest: "c".repeat(64),
          created_at: f.at,
          claim_token: "poll-token",
        }),
      );
      return found ? [{ id: "4", user: { login: "revu[bot]" } }] : [];
    };
    try {
      expect(
        await removeCommandEyes(
          {
            state: f.state,
            ref: f.pr,
            vcs: f.provider,
            post: true,
            expectedBotLogin: "revu[bot]",
            now: f.clock.now,
          },
          "123",
          () => true,
        ),
      ).toBe(false);
      expect(claims).toEqual([true]);
      expect(f.effects).not.toContain("delete");
      expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.removed_at).toBeNull();
      expect(f.state.getPrCommand(f.key)?.status).toBe("claimed");
    } finally {
      f.state.close();
    }
  });

for (const effect of ["runner", "review-post"] as const)
  test(`poll ${effect} commits dispatch and arbitration with a deferred webhook row`, async () => {
    const f = await serviceFixture();
    const repo = f.config.repos[0];
    if (!repo) throw new Error("missing repo");
    f.enqueue();
    expect(
      f.state.claimWebhookDelivery({ delivery_id: "d", lane: "ack", owner: "worker", now: f.at }),
    ).not.toBeNull();
    f.state.transitionWebhookDelivery({
      ...webhookClaimFence(f.state.getWebhookDelivery("d")),
      delivery_id: "d",
      owner: "worker",
      status: "queued",
      now: f.at,
    });
    expect(
      f.state.claimWebhookDelivery({ delivery_id: "d", lane: "execution", owner: "worker", now: f.at }),
    ).not.toBeNull();
    f.state.transitionWebhookDelivery({
      ...webhookClaimFence(f.state.getWebhookDelivery("d")),
      delivery_id: "d",
      owner: "worker",
      status: "deferred",
      phase: "execution",
      now: f.at,
    });
    f.comment.id = "124";
    f.enqueue("waiting");
    expect(
      f.state.claimWebhookDelivery({ delivery_id: "waiting", lane: "ack", owner: "worker", now: f.at }),
    ).not.toBeNull();
    f.state.transitionWebhookDelivery({
      ...webhookClaimFence(f.state.getWebhookDelivery("waiting")),
      delivery_id: "waiting",
      owner: "worker",
      status: "queued",
      now: f.at,
    });
    const due = f.state.getWebhookDelivery("d")?.next_attempt_at;
    if (!due) throw new Error("missing execution retry deadline");
    setSystemTime(new Date(f.at));
    const claim = {
      ...f.key,
      command: "review",
      actor: "owner",
      target_head: f.pr.head_sha,
      body_digest: "c".repeat(64),
      created_at: f.at,
      claim_token: "poll-token",
    };
    expect(f.state.claimPrCommand(claim)).toBe(false);
    await f.clock.advance(Date.parse(due) - f.clock.now());
    setSystemTime(f.clock.now());
    expect(f.state.claimPrCommand(claim)).toBe(true);
    expect(
      f.state.markPrCommandDispatched({
        prepared_head: "a".repeat(40),
        ...claim,
        claim_token: "wrong",
        now: f.at,
      }),
    ).toBe(false);
    expect(f.state.getCommandWebhook(f.key)?.dispatched_at).toBeNull();
    let writes = 0;
    const host = buildCommandHost({
      config: f.config,
      repo,
      repoPath: ".",
      pr: f.pr,
      provider: f.provider,
      state: f.state,
      deps: {
        now: () => due,
        runner: f.runner,
        review: async (input) => {
          const check = () => {
            expect(f.state.getPrCommand(f.key)?.dispatched_at).toBe(due);
            expect(f.state.getCommandWebhook(f.key)?.dispatched_at).toBe(due);
            expect(f.state.getCommandWebhook(f.key)?.command_claim_token).toBe("poll-token");
            writes++;
          };
          if (effect === "review-post") {
            input.onBeforeReviewPost?.("a".repeat(40));
            check();
          } else {
            if (!input.wrapRunner) throw new Error("missing runner wrapper");
            await input
              .wrapRunner(
                {
                  ...f.runner,
                  run: async () => {
                    check();
                    return f.runner.run({ agent: "reviewer", cwd: ".", prompt: "" });
                  },
                },
                f.pr.head_sha,
              )
              .run({ agent: "reviewer", cwd: ".", prompt: "" });
          }
          return { exitCode: 0, posted: true, findings: 0, inline: 0, overflow: 0 };
        },
      },
    });
    try {
      expect(host.opts.acquireReviewLease()).toBe(true);
      host.opts.onClaim?.("poll-token", f.key.comment_id);
      await host.opts.review({ profile: "standard", full: true, automatic: false });
      expect(writes).toBe(1);
      expect(f.state.finishPrCommand({ ...claim, status: "completed", reply: "Done" })).toBe(true);
      expect(f.state.commandSpendBlocker({ ...f.key, comment_id: "124" })).toBe("123");
      expect(
        f.state.markPrCommandDispatched({
          prepared_head: "a".repeat(40),
          ...claim,
          claim_token: "wrong",
          now: f.at,
        }),
      ).toBe(false);
    } finally {
      host.release();
      f.state.close();
    }
  });

for (const lane of ["poll", "poll-webhook", "worker"] as const)
  test(`${lane} fix dispatch records fenced evidence without blocking an older queued review`, async () => {
    const f = await serviceFixture();
    f.enqueue();
    expect(
      f.state.claimWebhookDelivery({ delivery_id: "d", lane: "ack", owner: "worker", now: f.at }),
    ).not.toBeNull();
    f.state.transitionWebhookDelivery({
      ...webhookClaimFence(f.state.getWebhookDelivery("d")),
      delivery_id: "d",
      owner: "worker",
      status: "queued",
      now: f.at,
    });
    const fix = {
      ...f.key,
      comment_id: "124",
      command: "fix" as const,
      actor: "owner",
      target_head: f.pr.head_sha,
      body_digest: "c".repeat(64),
      created_at: new Date(Date.parse(f.at) + 1000).toISOString(),
      claim_token: "fix-token",
    };
    const commit = spyOn(f.state, "commitCommandSpend");
    try {
      if (lane !== "poll") {
        f.state.admitWebhookDelivery(
          { ...fix, delivery_id: "fix", event: "issue_comment", received_at: f.at },
          { status: "pending_ack" },
        );
        expect(
          f.state.claimWebhookDelivery({ delivery_id: "fix", lane: "ack", owner: "worker", now: f.at }),
        ).not.toBeNull();
        expect(
          f.state.transitionWebhookDelivery({
            ...webhookClaimFence(f.state.getWebhookDelivery("fix")),
            delivery_id: "fix",
            owner: "worker",
            status: "queued",
            now: f.at,
          }),
        ).toBe(true);
      }
      // Polling is allowed to claim a newer fix while the older review is queued.
      if (lane === "worker") {
        // Let the older review wait for capacity while the fix is claimed by execution.
        expect(
          f.state.claimWebhookDelivery({ delivery_id: "d", lane: "execution", owner: "worker", now: f.at }),
        ).not.toBeNull();
        expect(
          f.state.transitionWebhookDelivery({
            ...webhookClaimFence(f.state.getWebhookDelivery("d")),
            delivery_id: "d",
            owner: "worker",
            status: "deferred",
            phase: "execution",
            now: f.at,
          }),
        ).toBe(true);
        expect(
          f.state.claimWebhookDelivery({ delivery_id: "fix", lane: "execution", owner: "worker", now: f.at }),
        ).not.toBeNull();
        expect(
          f.state.claimWebhookPrCommand({
            ...webhookClaimFence(f.state.getWebhookDelivery("fix")),
            ...fix,
            delivery_id: "fix",
            owner: "worker",
          }),
        ).toBe(true);
      } else expect(f.state.claimPrCommand(fix)).toBe(true);
      expect(f.state.getPrCommand(fix)?.spend_blocked_by).toBeNull();
      expect(f.state.firstWebhookSpend(f.key)?.comment_id).toBe("123");
      expect(
        f.state.markPrCommandDispatched({
          prepared_head: "a".repeat(40),
          ...fix,
          claim_token: "wrong",
          now: f.at,
        }),
      ).toBe(false);
      expect(f.state.getPrCommand(fix)?.dispatched_at).toBeNull();
      const dispatch = () =>
        lane === "worker"
          ? f.state.markWebhookDispatched({
              prepared_head: "a".repeat(40),
              ...webhookClaimFence(f.state.getWebhookDelivery("fix")),
              delivery_id: "fix",
              owner: "worker",
              now: f.at,
            })
          : f.state.markPrCommandDispatched({ prepared_head: "a".repeat(40), ...fix, now: f.at });
      expect(dispatch()).toBe(true);
      expect(f.state.getPrCommand(fix)?.dispatched_at).toBe(f.at);
      if (lane !== "poll") expect(f.state.getWebhookDelivery("fix")?.dispatched_at).toBe(f.at);
      expect(f.state.releaseUndispatchedPrCommand(fix)).toBe(false);
      expect(f.state.getWebhookDelivery("d")?.spend_blocked_by).toBeNull();
      expect(commit).not.toHaveBeenCalled();
      expect(() => f.state.commitCommandSpend(fix)).toThrow("dispatched spend candidate");
      expect(f.state.finishPrCommand({ ...fix, status: "completed", reply: "Fixed" })).toBe(true);
      if (lane === "worker") await f.clock.advance(30_000);
      expect(f.state.commandSpendBlocker(f.key)).toBeNull();
      const review = { ...fix, ...f.key, command: "review", created_at: f.at, claim_token: "review-token" };
      expect(f.state.claimPrCommand(review)).toBe(true);
      expect(
        f.state.markPrCommandDispatched({
          prepared_head: "a".repeat(40),
          ...review,
          now: new Date(f.clock.now()).toISOString(),
        }),
      ).toBe(true);
      await f.runner.run({ agent: "reviewer", cwd: ".", prompt: "" });
      expect(f.effects).toEqual(["run"]);
      expect(f.state.finishPrCommand({ ...review, status: "completed", reply: "Reviewed" })).toBe(true);
    } finally {
      commit.mockRestore();
      f.state.close();
    }
  });

test("fix command host first Runner call leaves an older acknowledged review runnable", async () => {
  const f = await serviceFixture();
  const repo = f.config.repos[0];
  if (!repo) throw new Error("missing repo");
  repo.fix_agent = true;
  f.enqueue();
  expect(
    f.state.claimWebhookDelivery({ delivery_id: "d", lane: "ack", owner: "worker", now: f.at }),
  ).not.toBeNull();
  f.state.transitionWebhookDelivery({
    ...webhookClaimFence(f.state.getWebhookDelivery("d")),
    delivery_id: "d",
    owner: "worker",
    status: "queued",
    now: f.at,
  });
  const fix = {
    ...f.key,
    comment_id: "124",
    command: "fix",
    actor: "owner",
    target_head: f.pr.head_sha,
    body_digest: "c".repeat(64),
    created_at: new Date(Date.parse(f.at) + 1000).toISOString(),
    claim_token: "fix-host",
  };
  expect(f.state.claimPrCommand(fix)).toBe(true);
  const findings = spyOn(f.state, "listOpenFindings").mockReturnValue([
    {
      fingerprint: "a".repeat(40),
      comment_id: "9",
      thread_id: "t",
      last_seen_comment_id: null,
      last_seen_at: null,
      outcome: null,
      outcome_at: null,
      learning_id: null,
      file: "a.ts",
      line: 1,
      rule_id: null,
      severity: "medium",
      current_line: null,
      current_path: null,
      current_sha: null,
      current_blob: null,
      fix_notified: false,
      fix_pending_effect: null,
    },
  ]);
  f.provider.listThreads = async () => ({
    status: "ok",
    notes: [],
    threads: [
      {
        id: "t",
        fingerprint: "a".repeat(40),
        resolved: false,
        file: "a.ts",
        line: 1,
        comments: [],
      },
    ],
  });
  const host = buildCommandHost({
    config: f.config,
    repo,
    repoPath: ".",
    pr: f.pr,
    provider: f.provider,
    state: f.state,
    deps: {
      now: () => f.at,
      runner: f.runner,
      fix: async (input) => {
        await input.runner.run({ agent: "fixer", cwd: ".", prompt: "" });
        return { status: "completed", reply: "Fixed", cost_complete: true };
      },
      review: async (input) => {
        if (!input.wrapRunner) throw new Error("missing runner wrapper");
        await input.wrapRunner(f.runner, "a".repeat(40)).run({ agent: "reviewer", cwd: ".", prompt: "" });
        return { exitCode: 0, posted: true, findings: 0, inline: 0, overflow: 0 };
      },
    },
  });
  try {
    expect(host.opts.acquireReviewLease()).toBe(true);
    host.opts.onClaim?.(fix.claim_token, fix.comment_id);
    expect(await host.opts.fix?.(fix)).toMatchObject({ status: "completed" });
    expect(f.state.getPrCommand(fix)?.dispatched_at).toBe(f.at);
    expect(f.state.getWebhookDelivery("d")?.spend_blocked_by).toBeNull();
    expect(f.state.finishPrCommand({ ...fix, status: "completed", reply: "Fixed" })).toBe(true);
    const review = { ...fix, ...f.key, command: "review", created_at: f.at, claim_token: "review-host" };
    expect(f.state.commandSpendBlocker(review)).toBeNull();
    expect(f.state.claimPrCommand(review)).toBe(true);
    host.opts.onClaim?.(review.claim_token, review.comment_id);
    await host.opts.review({ profile: "standard", full: true, automatic: false });
    expect(f.state.getPrCommand(review)?.dispatched_at).toBe(f.at);
    expect(f.effects).toEqual(["run", "run"]);
  } finally {
    host.release();
    findings.mockRestore();
    f.state.close();
  }
});

test("displaced eyes callback cannot reacquire an absent effect lease before the newer due time", async () => {
  const f = await serviceFixture();
  f.enqueue();
  expect(
    f.state.claimWebhookDelivery({ delivery_id: "d", owner: "worker", lane: "ack", now: f.at }),
  ).not.toBeNull();
  f.state.transitionWebhookDelivery({
    ...webhookClaimFence(f.state.getWebhookDelivery("d")),
    delivery_id: "d",
    owner: "worker",
    status: "queued",
    now: f.at,
  });
  const opts = {
    state: f.state,
    ref: f.pr,
    vcs: f.provider,
    post: true,
    expectedBotLogin: "revu[bot]",
    now: f.clock.now,
  };
  let resume!: () => void;
  let listed!: () => void;
  const waiting = new Promise<void>((resolve) => {
    listed = resolve;
  });
  const suspended = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let listings = 0;
  let posts = 0;
  f.provider.listIssueCommentReactions = async () => {
    if (++listings === 1) {
      listed();
      await suspended;
    }
    return [];
  };
  f.provider.addIssueCommentReaction = async () => {
    posts++;
    throw Object.assign(new Error("HTTP 429"), { status: 429 });
  };
  const old = addCommandEyes(opts, "123", () => true);
  try {
    await waiting;
    await f.clock.advance(11 * 60_000);
    expect(
      f.state.claimPrCommand({
        ...f.key,
        command: "review",
        actor: "owner",
        target_head: f.pr.head_sha,
        body_digest: "c".repeat(64),
        created_at: f.at,
        claim_token: "terminal",
      }),
    ).toBe(true);
    expect(
      f.state.finishPrCommand({ ...f.key, claim_token: "terminal", status: "completed", reply: "Done" }),
    ).toBe(true);
    // A terminal, unconfirmed reply still permits L eyes recovery after takeover.
    await addCommandEyes(opts, "123", () => true);
    const evidence = f.state.getCommandEffect({ ...f.key, effect: "eyes-add" });
    expect(posts).toBe(1);
    expect(evidence?.next_at).toBe(new Date(f.clock.now() + 300_000).toISOString());
    resume();
    await old;
    expect(posts).toBe(1);
    expect(f.state.getCommandEffect({ ...f.key, effect: "eyes-add" })).toEqual(evidence);
  } finally {
    resume();
    await old;
    f.state.close();
  }
});

for (const lane of ["L", "S"] as const)
  test(`${lane}: each eyes DELETE persists its own count and future due time, including a later crash`, async () => {
    const f = await serviceFixture();
    f.enqueue();
    if (lane === "L") {
      expect(
        f.state.claimWebhookDelivery({ delivery_id: "d", owner: "worker", lane: "ack", now: f.at }),
      ).not.toBeNull();
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(f.state.getWebhookDelivery("d")),
        delivery_id: "d",
        owner: "worker",
        status: "queued",
        now: f.at,
      });
    }
    f.state.recordPrCommandReactionIntent({ ...f.key, content: "eyes" });
    if (lane === "S") f.state.cancelQueuedWebhookDeliveries({ ...f.key, now: f.at });
    else {
      f.state.claimPrCommand({
        ...f.key,
        command: "review",
        actor: "owner",
        target_head: f.pr.head_sha,
        body_digest: "c".repeat(64),
        created_at: f.at,
        claim_token: "cleanup",
      });
      f.state.finishPrCommand({ ...f.key, claim_token: "cleanup", status: "completed", reply: "Done" });
      f.state.markPrCommandReplyPosted(f.key);
      f.state.recordPrCommandReactionIntent({ ...f.key, content: "+1" });
      f.state.recordPrCommandReactionAdded({ ...f.key, content: "+1" });
    }
    const opts = {
      state: f.state,
      ref: f.pr,
      vcs: f.provider,
      post: true,
      expectedBotLogin: "revu[bot]",
      now: f.clock.now,
    };
    f.provider.listIssueCommentReactions = async () =>
      ["4", "6"].map((id) => ({ id, user: { login: "revu[bot]" } }));
    const deletes: { at: number; evidence: ReturnType<typeof f.state.getCommandEffect> }[] = [];
    f.provider.deleteIssueCommentReaction = async () => {
      deletes.push({
        at: f.clock.now(),
        evidence: f.state.getCommandEffect({ ...f.key, effect: "eyes-delete" }),
      });
      if (deletes.length === 1) {
        await f.clock.advance(120_000);
        return "deleted";
      }
      throw new Error("crash during second DELETE");
    };
    try {
      expect(await removeCommandEyes(opts, "123", () => true)).toBe(false);
      expect(deletes).toHaveLength(2);
      for (const [index, delay] of [60_000, 300_000].entries()) {
        expect(deletes[index]?.evidence).toMatchObject({
          attempts: index + 1,
          next_at: new Date((deletes[index]?.at ?? Number.NaN) + delay).toISOString(),
        });
      }
      const evidence = f.state.getCommandEffect({ ...f.key, effect: "eyes-delete" });
      expect(evidence).toMatchObject({
        attempts: 2,
        next_at: new Date(f.clock.now() + 300_000).toISOString(),
      });
      await removeCommandEyes(opts, "123", () => true);
      expect(deletes).toHaveLength(2);
    } finally {
      f.state.close();
    }
  });
