import type { Database } from "bun:sqlite";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import {
  type CommandExecutorOptions,
  processPrCommand,
  processPrCommands,
} from "../src/feedback/command-executor.ts";
import { selectOpenThreadFindings } from "../src/feedback/finding.ts";
import { isRevuAuthored } from "../src/feedback/trust.ts";
import { SubscriptionAdmissionDeferredError } from "../src/runner/codex-route.ts";
import { type PrState, StateDb } from "../src/state/db.ts";
import { SubscriptionLimitError } from "../src/state/subscription.ts";
import {
  GITHUB_COMMENT_BODY_LIMIT,
  type IssueComment,
  type PrInfo,
  type VcsProvider,
  isRevuMarkerBody,
  truncateGithubCommentBody,
} from "../src/vcs/provider.ts";
import {
  CommandDispatchDeferredError,
  POLL_CURSOR_TABLE,
  pollCommentOutcome,
} from "../src/webhook/lifecycle.ts";
import type { WebhookDelivery } from "../src/webhook/types.ts";
import { controlledWork } from "./helpers/webhook-worker/clock.ts";

afterEach(() => setSystemTime());

test("single webhook commands bypass ID and timestamp poll cutoffs but share receipt dedup", async () => {
  const f = fixture([], "2026-10-01T00:00:00.000Z", true, "9999");
  const supplied = comment("1", "@revu review");
  setSystemTime(Date.parse(time) + 60_000);
  f.opts.now = Date.now;
  const first = await processPrCommand(f.opts, supplied);
  expect(first.reviewRan).toBe(true);
  expect(f.cursors).toEqual([]);
  expect((await processPrCommand(f.opts, supplied)).dispatch).toBe("superseded");
  expect(f.intents).toHaveLength(1);
});

test("single webhook commands enforce age independently of polling cutoffs", async () => {
  const f = fixture([], null);
  setSystemTime(Date.parse(time) + 24 * 3_600_000 + 1);
  f.opts.now = Date.now;
  expect((await processPrCommand(f.opts, comment("1", "@revu review"))).dispatch).toBe("ignored");
  expect(f.intents).toHaveLength(0);
  expect(f.claims).toHaveLength(0);
});

test("competing immutable webhook claims run at most once and classify losing claim", async () => {
  const f = fixture([], time);
  setSystemTime(Date.parse(time) + 60_000);
  f.opts.now = Date.now;
  const results = await Promise.all([
    processPrCommand(f.opts, comment("1", "@revu review")),
    processPrCommand(f.opts, comment("1", "@revu review")),
  ]);
  expect(f.intents).toHaveLength(1);
  expect(results.map((result) => result.dispatch).sort()).toEqual(["superseded", "terminal"]);
  expect(f.replies).toHaveLength(1);
});

for (const command of ["review", "fix"] as const) {
  for (const boundary of ["authorization", "reaction", "budget", "callback"] as const) {
    test(`${command} loses ownership while awaiting ${boundary} without terminal delivery`, async () => {
      const f = fixture([], null);
      setSystemTime(Date.parse(time) + 60_000);
      f.opts.now = Date.now;
      let owns = true;
      let callbacks = 0;
      let dispatches = 0;
      let terminals = 0;
      const entered = controlledWork();
      const resume = controlledWork();
      const wait = async () => {
        entered.resolve();
        await resume.promise;
      };
      f.opts.ownsCommand = () => owns;
      f.opts.beforeDispatch = () => {
        dispatches++;
        return true;
      };
      const finish = f.opts.state.finishPrCommand;
      f.opts.state.finishPrCommand = (input) => {
        terminals++;
        return finish(input);
      };
      f.opts.vcs.collaboratorPermission = async () => {
        if (boundary === "authorization") await wait();
        return "write";
      };
      f.opts.vcs.addIssueCommentReaction = async () => {
        if (boundary === "reaction") await wait();
        return undefined;
      };
      f.opts.canSpend = async () => {
        if (boundary === "budget") await wait();
        return true;
      };
      f.opts.review = async () => {
        callbacks++;
        if (boundary === "callback") await wait();
        return {};
      };
      f.opts.fix = async () => {
        callbacks++;
        if (boundary === "callback") await wait();
        return { status: "completed", reply: "Fixed.", cost_complete: true };
      };
      const supplied = comment("1", `@revu ${command}`);
      supplied.author_association = "NONE";
      const processing = processPrCommand(f.opts, supplied);
      try {
        await entered.promise;
        owns = false;
        resume.resolve();
        expect((await processing).dispatch).toBe("lost");
        expect(callbacks).toBe(boundary === "callback" ? 1 : 0);
        expect(dispatches).toBe(boundary === "callback" ? 1 : 0);
        expect(terminals).toBe(0);
        expect(f.replies).toEqual([]);
        if (boundary === "authorization") expect(f.claims).toEqual([]);
      } finally {
        resume.resolve();
        await processing;
      }
    });
  }

  for (const accepted of [false, true]) {
    test(`${command} dispatch persistence ${accepted ? "precedes callback" : "rejection fences callback"}`, async () => {
      const f = fixture([], null);
      setSystemTime(Date.parse(time) + 60_000);
      f.opts.now = Date.now;
      const events: string[] = [];
      f.opts.ownsCommand = () => true;
      f.opts.beforeDispatch = () => {
        events.push("persist dispatch");
        return accepted;
      };
      f.opts.review = async () => {
        events.push("callback");
        return {};
      };
      f.opts.fix = async () => {
        events.push("callback");
        return { status: "completed", reply: "Fixed.", cost_complete: true };
      };
      let terminals = 0;
      const finish = f.opts.state.finishPrCommand;
      f.opts.state.finishPrCommand = (input) => {
        terminals++;
        return finish(input);
      };
      const result = await processPrCommand(f.opts, comment("1", `@revu ${command}`));
      expect(result.dispatch).toBe(accepted ? "terminal" : "lost");
      expect(events).toEqual(accepted ? ["persist dispatch", "callback"] : ["persist dispatch"]);
      expect(terminals).toBe(accepted ? 1 : 0);
      expect(f.replies).toHaveLength(accepted ? 1 : 0);
    });
  }
}

test("lost ownership at intake prevents claiming or effects", async () => {
  const f = fixture([], null);
  f.opts.ownsCommand = () => false;
  expect((await processPrCommand(f.opts, comment("1", "@revu review"))).dispatch).toBe("lost");
  expect(f.claims).toEqual([]);
  expect(f.intents).toEqual([]);
  expect(f.replies).toEqual([]);
});

const head = "a".repeat(40);
const time = "2026-09-19T00:00:00.000Z";
const ref: PrInfo = {
  repo: "owner/repo",
  number: 1,
  base_sha: "b".repeat(40),
  head_sha: head,
  base_ref: "main",
  head_ref: "work",
  author: "author",
};

function comment(id: string, body: string): IssueComment {
  return {
    id,
    body,
    author: { login: "member", type: "User" },
    author_association: "MEMBER",
    created_at: time,
    updated_at: "2026-09-19T00:01:00.000Z",
  };
}

function fixture(
  comments: IssueComment[],
  cutoff: string | null,
  canSpend = true,
  afterId = cutoff ? "0" : null,
) {
  const claims: string[] = [];
  const replies: string[] = [];
  const intents: unknown[] = [];
  const cursors: { since: string; since_id: string }[] = [];
  const diagnostics: string[] = [];
  const receipts: { comment_id: string; status: "completed" | "refused" | "failed" }[] = [];
  const durable = new Map<string, Record<string, unknown>>();
  const reactions = new Map<string, Record<string, unknown>>();
  const reactionRow = (key: { comment_id: string; content: string }) => {
    const row = reactions.get(`${key.comment_id}:${key.content}`);
    if (!row) throw new Error("missing fake reaction intent");
    return row;
  };
  const state: CommandExecutorOptions["state"] = {
    commandSpendBlocker: () => null,
    acquireCommandEffects: () => true,
    renewCommandEffects: () => true,
    refreshCommandEffect: () => true,
    releaseCommandEffects: () => {},
    getCommandEffect: () => null,
    prepareCommandEffect: () => true,
    prepareEffectDispatch: () => true,
    settleEffectNotDispatched: () => {},
    failCommandEffect: () => {},
    beginEyesAttempt: () => "fake-attempt",
    settleEyesAttempt: () => {},
    hasUnresolvedEyes: () => false,
    getCommandWebhook: () => null,
    listCommandEyesWork: () => [],
    acquirePrCommandDelivery: ({ comment_id, owner }) => {
      const row = durable.get(comment_id);
      if (!row || row.delivery_owner) return false;
      row.delivery_owner = owner;
      return true;
    },
    renewPrCommandDelivery: ({ comment_id, owner }) => durable.get(comment_id)?.delivery_owner === owner,
    releasePrCommandDelivery: ({ comment_id, owner }) => {
      const row = durable.get(comment_id);
      if (row?.delivery_owner === owner) row.delivery_owner = null;
    },
    normalizePrCommandReply: ({ comment_id, owner, reply }) => {
      const row = durable.get(comment_id);
      if (!row || row.delivery_owner !== owner) return false;
      row.reply = reply;
      return true;
    },
    getPrCommand: ({ comment_id }) =>
      (durable.get(comment_id) as unknown as ReturnType<StateDb["getPrCommand"]>) ?? null,
    recordPrCommandReactionIntent: (key) => {
      const id = `${key.comment_id}:${key.content}`;
      if (!reactions.has(id))
        reactions.set(id, { ...key, intent_at: new Date().toISOString(), reaction_id: null });
    },
    getPrCommandReaction: (key) =>
      (reactions.get(`${key.comment_id}:${key.content}`) as unknown as ReturnType<
        StateDb["getPrCommandReaction"]
      >) ?? null,
    recordPrCommandReactionIdentity: (key) => {
      reactionRow(key).reaction_id = key.reaction_id;
    },
    recordPrCommandReactionAdded: (key) => {
      Object.assign(reactionRow(key), key, {
        added_at: new Date().toISOString(),
      });
    },
    recordPrCommandReactionDeleted: (key) => {
      reactionRow(key).deleted_reaction_id = key.reaction_id;
    },
    recordPrCommandReactionRemoved: (key) => {
      reactionRow(key).removed_at = new Date().toISOString();
    },
    recordPrCommandReactionError: (key) => {
      reactionRow(key).last_error = key.error;
    },
    recordPrCommandReplyAttempt: ({ comment_id }) => {
      const row = durable.get(comment_id);
      if (!row) throw new Error("missing fake receipt");
      row.reply_attempted_at = new Date().toISOString();
      row.delivery_attempts = Number(row.delivery_attempts) + 1;
    },
    recordPrCommandDeliveryError: (key) => {
      Object.assign(durable.get(key.comment_id) ?? {}, key, { delivery_error: key.error });
    },
    getPrState: () =>
      ({
        commands_since: cutoff,
        commands_since_id: cutoff ? "0" : null,
        commands_after_id: afterId,
      }) as PrState,
    initializeCommandCutoff: () => time,
    advanceCommandCursor: ({ since, since_id }) => {
      cursors.push({ since, since_id });
      return true;
    },
    claimPrCommand: (input) => {
      if (claims.includes(input.comment_id)) return false;
      claims.push(input.comment_id);
      durable.set(input.comment_id, { ...input, status: "claimed" });
      return true;
    },
    deferPrCommand: ({ comment_id }) => {
      const index = claims.indexOf(comment_id);
      if (index < 0) return false;
      claims.splice(index, 1);
      durable.delete(comment_id);
      return true;
    },
    renewPrCommand: () => true,
    finishPrCommand: (input) => {
      const { comment_id, status } = input;
      durable.set(comment_id, {
        ...input,
        claim_token: null,
        delivery_attempts: 0,
        updated_at: new Date().toISOString(),
      });
      receipts.push({ comment_id, status });
      return true;
    },
    markPrCommandReplyPosted: (key) => {
      Object.assign(durable.get(key.comment_id) ?? {}, key, { reply_posted_at: new Date().toISOString() });
    },
    markPrCommandAcked: ({ comment_id }) => {
      const index = receipts.findIndex((item) => item.comment_id === comment_id);
      if (index >= 0) receipts.splice(index, 1);
    },
    listPendingPrCommands: () => receipts,
    listClaimedPrCommands: () => [],
    setPrIgnored: () => undefined,
    listOpenFindings: () => [],
    getPrCommandFixPublication: () => null,
    preparePrCommandFixRecovery: () => true,
  };
  const vcs = {
    listIssueComments: async () => comments,
    postIssueComment: async (_ref: PrInfo, body: string) => {
      replies.push(body.replace(/\n\n<!-- revu:command-reply:[^>]+ -->$/, ""));
      return comment("reply", body);
    },
    addIssueCommentReaction: async () => undefined,
    listIssueCommentReactions: async () => [],
    deleteIssueCommentReaction: async () => "deleted",
    collaboratorPermission: async () => "write",
    listThreads: async () => ({ status: "ok" as const, threads: [], notes: [] }),
  } as unknown as VcsProvider;
  const opts: CommandExecutorOptions = {
    post: true,
    expectedBotLogin: "revu[bot]",
    ref,
    state,
    vcs,
    review: async (intent) => {
      intents.push(intent);
      return {};
    },
    canSpend: () => canSpend,
    acquireReviewLease: () => true,
    onDiagnostic: (message) => diagnostics.push(message),
  };
  return { opts, claims, replies, intents, cursors, diagnostics };
}

for (const command of ["review", "ultrareview"] as const) {
  for (const failure of [new Error("unsafe subscription storage"), "invalid one-hop fallback", undefined]) {
    test(`${command} preflight failure (${String(failure)}) is terminal and does not block ignore`, async () => {
      const f = fixture([comment("1", `@revu ${command}`), comment("2", "@revu ignore")], time);
      let preflights = 0;
      let budgetChecks = 0;
      const ignored: boolean[] = [];
      f.opts.preflightReview = async () => {
        preflights++;
        throw failure;
      };
      f.opts.canSpend = () => {
        budgetChecks++;
        return true;
      };
      f.opts.state.setPrIgnored = ({ ignored: value }) => {
        ignored.push(value);
      };
      // Keep the failed receipt visible instead of removing it after acknowledgement.
      f.opts.state.markPrCommandAcked = () => undefined;
      expect(await processPrCommands(f.opts)).toEqual({ reviewRan: false, command, status: "failed" });
      expect(f.claims).toEqual(["1"]);
      expect(f.opts.state.listPendingPrCommands(ref.repo, ref.number)).toMatchObject([
        { comment_id: "1", status: "failed" },
      ]);
      expect(f.replies).toEqual([failure instanceof Error ? failure.message : String(failure)]);
      expect(f.cursors).toEqual([{ since: "2026-09-19T00:01:00.000Z", since_id: "1" }]);
      expect(f.intents).toEqual([]);
      expect(budgetChecks).toBe(0);
      expect(ignored).toEqual([]);
      expect(await processPrCommands(f.opts)).toEqual({
        reviewRan: false,
        command: "ignore",
        status: "completed",
      });
      expect(preflights).toBe(1);
      expect(f.claims).toEqual(["1", "2"]);
      expect(ignored).toEqual([true]);
    });
  }
  test(`${command} admission preflight deferral leaves command and cursor retryable`, async () => {
    const f = fixture([comment("1", `@revu ${command}`)], time);
    f.opts.preflightReview = async () => {
      throw new SubscriptionAdmissionDeferredError({
        classification: "known",
        resetsAt: Date.now() + 3600000,
      });
    };
    expect(await processPrCommands(f.opts)).toEqual({ reviewRan: false, command });
    expect(f.claims).toEqual([]);
    expect(f.cursors).toEqual([]);
    expect(f.replies).toEqual([]);
    expect(f.intents).toEqual([]);
    f.opts.preflightReview = async () => undefined;
    expect(await processPrCommands(f.opts)).toEqual({ reviewRan: true, command, status: "completed" });
    expect(f.claims).toEqual(["1"]);
  });
}

test("runtime exhaustion after work starts remains terminal and never replays a command", async () => {
  const f = fixture([comment("1", "@revu ultrareview")], time);
  let started = 0;
  f.opts.review = async () => {
    started++;
    throw new SubscriptionLimitError({ classification: "known", resetsAt: Date.now() + 3600000 });
  };
  expect(await processPrCommands(f.opts)).toMatchObject({ status: "failed", reviewRan: false });
  await processPrCommands(f.opts);
  expect(started).toBe(1);
  expect(f.claims).toEqual(["1"]);
});

test("admission deferral cannot delete another owner or a terminal command receipt", async () => {
  const state = await StateDb.open(":memory:");
  try {
    const input = { repo: ref.repo, pr: ref.number, comment_id: "1", claim_token: "owner" };
    expect(
      state.claimPrCommand({
        ...input,
        command: "review",
        actor: "member",
        target_head: head,
        body_digest: "a".repeat(64),
        created_at: time,
      }),
    ).toBe(true);
    expect(state.deferPrCommand({ ...input, claim_token: "other" })).toBe(false);
    expect(state.renewPrCommand(input)).toBe(true);
    expect(state.deferPrCommand(input)).toBe(true);
    expect(state.renewPrCommand(input)).toBe(false);
    expect(
      state.claimPrCommand({
        ...input,
        command: "review",
        actor: "member",
        target_head: head,
        body_digest: "a".repeat(64),
        created_at: time,
      }),
    ).toBe(true);
    expect(state.finishPrCommand({ ...input, status: "failed", result: "started work failed" })).toBe(true);
    expect(state.deferPrCommand(input)).toBe(false);
  } finally {
    state.close();
  }
});

test("truncates aggregate fix prompts at the GitHub UTF-8 limit", () => {
  const suffix = "\n\n[revu: fix prompt truncated]";
  const room = GITHUB_COMMENT_BODY_LIMIT - Buffer.byteLength(suffix, "utf8");
  const body = `${"a".repeat(room - 1)}😀${"z".repeat(Buffer.byteLength(suffix) + 1)}`;
  const truncated = truncateGithubCommentBody(body, suffix);

  expect(Buffer.byteLength(truncated, "utf8")).toBeLessThanOrEqual(GITHUB_COMMENT_BODY_LIMIT);
  expect(Buffer.from(truncated).toString("utf8")).toBe(truncated);
  expect(truncated).toBe(`${"a".repeat(room - 1)}${suffix}`);
  expect(truncated.endsWith(suffix)).toBe(true);
  expect(truncateGithubCommentBody("No open revu findings.", suffix)).toBe("No open revu findings.");
});

test("selectOpenThreadFindings preserves prior open-state order and fingerprint filtering", () => {
  const open = [
    { fingerprint: "a", comment_id: "1", rule_id: null, severity: "high", file: "a.ts", line: 1 },
    { fingerprint: "missing", comment_id: "2", rule_id: null, severity: "low", file: "missing.ts", line: 2 },
    { fingerprint: "b", comment_id: "3", rule_id: "rule", severity: "medium", file: "b.ts", line: 3 },
  ] as Parameters<typeof selectOpenThreadFindings>[0];
  const threads = [
    {
      id: "b",
      fingerprint: "b",
      file: "b.ts",
      line: 3,
      resolved: false,
      comments: [
        {
          body: "B",
          id: "b",
          author: "revu",
          author_is_bot: true,
          created_at: time,
          path: "b.ts",
          original_line: 3,
          original_commit_id: head,
        },
      ],
    },
    {
      id: "a",
      fingerprint: "a",
      file: "a.ts",
      line: 1,
      resolved: false,
      comments: [
        {
          body: "A",
          id: "a",
          author: "revu",
          author_is_bot: true,
          created_at: time,
          path: "a.ts",
          original_line: 1,
          original_commit_id: head,
        },
      ],
    },
  ] as Parameters<typeof selectOpenThreadFindings>[1];
  expect(
    selectOpenThreadFindings(open, threads).map((finding) => [
      finding.fingerprint,
      finding.title,
      finding.rule_id,
    ]),
  ).toEqual([
    ["a", "A", undefined],
    ["b", "B", "rule"],
  ]);
});

test("resolved threads are omitted from selectors and fix prompts", async () => {
  const open = [
    { fingerprint: "resolved", comment_id: "1", rule_id: null, severity: "high", file: "a.ts", line: 1 },
    { fingerprint: "open", comment_id: "2", rule_id: null, severity: "high", file: "b.ts", line: 2 },
  ] as Parameters<typeof selectOpenThreadFindings>[0];
  const thread = (fingerprint: string, resolved: boolean, body: string) => ({
    id: fingerprint,
    fingerprint,
    file: "a.ts",
    line: 1,
    resolved,
    comments: [
      {
        body,
        id: fingerprint,
        author: "revu",
        author_is_bot: true,
        created_at: time,
        path: "a.ts",
        original_line: 1,
        original_commit_id: head,
      },
    ],
  });
  const threads = [thread("resolved", true, "Resolved"), thread("open", false, "Open")];
  const [resolvedState, openState] = open as [(typeof open)[number], (typeof open)[number]];
  const [resolvedThread, openThread] = threads as [(typeof threads)[number], (typeof threads)[number]];
  expect(selectOpenThreadFindings(open, threads).map((finding) => finding.title)).toEqual(["Open"]);
  expect(
    selectOpenThreadFindings(
      [openState],
      [thread("open", false, "First"), thread("open", false, "Last")],
    ).map((finding) => finding.title),
  ).toEqual(["Last"]);

  const resolved = fixture([comment("1", "@revu fix")], time);
  resolved.opts.state.listOpenFindings = () => [resolvedState];
  resolved.opts.vcs.listThreads = async () => ({ status: "ok", threads: [resolvedThread], notes: [] });
  await processPrCommands(resolved.opts);
  expect(resolved.replies).toEqual(["No open revu findings."]);

  const unresolved = fixture([comment("1", "@revu fix")], time);
  unresolved.opts.state.listOpenFindings = () => [openState];
  unresolved.opts.vcs.listThreads = async () => ({ status: "ok", threads: [openThread], notes: [] });
  await processPrCommands(unresolved.opts);
  expect(unresolved.replies[0]).toContain("Open");
});

test("prompt-only fix replies fence literal data and omit whole findings within the byte limit", async () => {
  for (const count of [1, 20, 100]) {
    const run = fixture([comment("1", "@revu fix")], time);
    const body =
      count === 100
        ? "` ".repeat(4095).concat("`x")
        : `<details>@user</details>\n${"`".repeat(12)}\n${"😀".repeat(2000)}`;
    const rows = Array.from({ length: count }, (_, index) => ({
      fingerprint: `fp-${index}`,
      comment_id: `${index}`,
      rule_id: null,
      severity: index === 0 ? "low" : "high",
      file: `a${String(count - index).padStart(3, "0")}.ts`,
      line: 1,
    })) as Parameters<typeof selectOpenThreadFindings>[0];
    run.opts.state.listOpenFindings = () => rows;
    run.opts.vcs.listThreads = async () => ({
      status: "ok",
      notes: [],
      threads: rows.map((row) => ({
        id: row.fingerprint,
        fingerprint: row.fingerprint,
        file: row.file,
        line: 1,
        resolved: false,
        comments: [
          {
            id: row.comment_id ?? "missing",
            body,
            author: "revu",
            author_is_bot: true,
            created_at: time,
            path: row.file,
            original_line: 1,
            original_commit_id: head,
          },
        ],
      })),
    });
    await processPrCommands(run.opts);
    const reply = run.replies[0] ?? "";
    const fence = "`".repeat(count === 100 ? 3 : 13);
    expect(reply).toStartWith(`${fence}text\n`);
    expect(reply).toEndWith(`\n${fence}`);
    expect(reply).toContain(body);
    expect(Buffer.byteLength(reply, "utf8")).toBeLessThanOrEqual(GITHUB_COMMENT_BODY_LIMIT);
    expect(reply).not.toContain("fix prompt truncated");
    if (count > 1) {
      expect(reply).toContain("findings omitted to fit GitHub");
      expect(reply).toContain("Review comment at @a001.ts");
      expect(reply).not.toContain(`Review comment at @${rows[0]?.file}`);
      expect(reply.indexOf("@a001.ts")).toBeLessThan(reply.indexOf("@a002.ts"));
      run.opts.state.listOpenFindings = () => [...rows].reverse();
      const reversed = fixture([comment("2", "@revu fix")], time);
      reversed.opts.state.listOpenFindings = run.opts.state.listOpenFindings;
      reversed.opts.vcs.listThreads = run.opts.vcs.listThreads;
      await processPrCommands(reversed.opts);
      expect(reversed.replies[0]).toBe(reply);
    }
  }
});

test("review lease defers a trusted spend command before receipt claim", async () => {
  const deferred = fixture([comment("1", "@revu review")], time);
  deferred.opts.acquireReviewLease = () => false;
  expect(await processPrCommands(deferred.opts)).toEqual({ reviewRan: false });
  expect(deferred.claims).toEqual([]);
  expect(deferred.intents).toEqual([]);
  expect(deferred.diagnostics).toEqual(["review lease unavailable; command deferred"]);
});

test("recognizes only positioned Revu markers and expected bot authors", () => {
  const fp = "a".repeat(40);
  const marker = (value: string) => `<!-- revu:${value} -->`;

  for (const body of [marker("summary"), `  ${marker("ACK")}  `, `${marker("summary")}\nbody`]) {
    expect(isRevuMarkerBody(body)).toBe(true);
  }
  for (const body of [`body\n${marker(fp)}`, `body\n${marker(`still-present:${fp}`)}`]) {
    expect(isRevuMarkerBody(body)).toBe(true);
  }
  for (const body of [
    `body\n${marker("summary")}`,
    `body\n${marker("ack")}`,
    `${marker(fp)}\nbody`,
    `${marker(`still-present:${fp}`)}\nbody`,
    marker("fake"),
    `text ${marker(fp)}`,
    `\`${marker(fp)}\``,
    `> ${marker(fp)}`,
    `quoted ${marker("summary")}`,
  ]) {
    expect(isRevuMarkerBody(body)).toBe(false);
  }
  expect(isRevuAuthored({ body: marker("fake"), author: " ReVu[BoT] " }, "revu[bot]")).toBe(true);
  expect(isRevuAuthored({ body: marker("fake"), author: "human" }, "revu[bot]")).toBe(false);
});

test("first poll skips history; subsequent command claims once", async () => {
  const first = fixture([comment("1", "@revu review")], null);
  expect(await processPrCommands(first.opts)).toEqual({
    reviewRan: false,
    status: "initialized",
  });
  const next = fixture([comment("1", "@revu review")], time);
  expect((await processPrCommands(next.opts)).command).toBe("review");
  expect(await processPrCommands(next.opts)).toEqual({ reviewRan: false });
  expect(next.claims).toEqual(["1"]);
});

test("fixed high-water excludes historical commands and later edits", async () => {
  const historical = fixture([{ ...comment("5", "@revu review"), updated_at: time }], time, true, "5");
  await processPrCommands(historical.opts);
  expect(historical.claims).toEqual([]);

  const state = await StateDb.open(":memory:");
  try {
    const initial = fixture([{ ...comment("5", "@revu review"), updated_at: time }], null);
    initial.opts.state = state;
    await processPrCommands(initial.opts);
    expect(state.getPrState(ref.repo, ref.number)?.commands_after_id).toBe("5");
    await processPrCommands(initial.opts);
    expect(initial.claims).toEqual([]);
  } finally {
    state.close();
  }

  const edited = fixture(
    [{ ...comment("5", "@revu review"), updated_at: "2026-09-20T00:00:00.000Z" }],
    time,
    true,
    "5",
  );
  await processPrCommands(edited.opts);
  expect(edited.intents).toEqual([]);
});

test("new numeric IDs execute across timestamp overlap; malformed IDs do not block valid cursor progress", async () => {
  const overlap = fixture([{ ...comment("6", "@revu review"), updated_at: time }], time, true, "5");
  expect((await processPrCommands(overlap.opts)).command).toBe("review");

  const malformed = fixture(
    [{ ...comment("broken", "@revu review"), updated_at: time }, comment("6", "@revu review")],
    time,
    true,
    "5",
  );
  await processPrCommands(malformed.opts);
  expect(malformed.claims).toEqual(["6"]);
  expect(malformed.diagnostics).toEqual(["invalid issue comment ID: broken"]);
  expect(malformed.cursors).toEqual([{ since: "2026-09-19T00:01:00.000Z", since_id: "6" }]);
});

test("composite cursor reaches a command beyond a 250-comment timestamp tie", async () => {
  const state = await StateDb.open(":memory:");
  const comments = Array.from({ length: 250 }, (_, index) =>
    comment(String(index + 1), index === 239 ? "@revu fix" : "noise"),
  );
  const vcs = {
    listIssueComments: async () => comments,
    postIssueComment: async (_ref: PrInfo, body: string) => comment("reply", body),
    addIssueCommentReaction: async () => undefined,
    listIssueCommentReactions: async () => [],
    deleteIssueCommentReaction: async () => "deleted",
    collaboratorPermission: async () => "write",
    listThreads: async () => ({ status: "ok" as const, threads: [], notes: [] }),
  } as unknown as VcsProvider;
  try {
    state.initializeCommandCutoff({
      repo: ref.repo,
      number: ref.number,
      since: time,
      since_id: "0",
      after_id: "0",
    });
    const run = () =>
      processPrCommands({
        post: true,
        expectedBotLogin: "revu[bot]",
        ref,
        state,
        vcs,
        review: async () => ({}),
        acquireReviewLease: () => true,
      });
    await run();
    await run();
    expect((await run()).command).toBe("fix");
    expect(state.getPrState(ref.repo, ref.number)).toMatchObject({
      commands_since: "2026-09-19T00:01:00.000Z",
      commands_since_id: "240",
    });
  } finally {
    state.close();
  }
});

test("commands honor budget, prompt-only fix, ignore, and ultra intent", async () => {
  const refused = fixture([comment("1", "@revu review")], time, false);
  expect((await processPrCommands(refused.opts)).status).toBe("refused");
  expect(refused.intents).toEqual([]);
  const fix = fixture([comment("2", "@revu fix")], time);
  await processPrCommands(fix.opts);
  expect(fix.replies).toEqual(["No open revu findings."]);
  const ultra = fixture([comment("3", "@revu ultrareview")], time);
  await processPrCommands(ultra.opts);
  expect(ultra.intents).toEqual([
    {
      profile: "deep",
      full: true,
      automatic: false,
      reviewerEffort: "high",
      correctnessSamples: 3,
    },
  ]);
});

test("receipt-pending fixes retain their command claim", async () => {
  const state = await StateDb.open(":memory:");
  const replies: string[] = [];
  const reactions: string[] = [];
  const vcs = {
    listIssueComments: async () => [comment("1", "@revu fix")],
    postIssueComment: async (_ref: PrInfo, body: string) => {
      replies.push(body.replace(/\n\n<!-- revu:command-reply:[^>]+ -->$/, ""));
      return comment("reply", body);
    },
    addIssueCommentReaction: async (_ref: PrInfo, id: string, reaction: string) => {
      reactions.push(`${id}:${reaction}`);
    },
    listIssueCommentReactions: async () => [],
    deleteIssueCommentReaction: async () => "deleted",
    collaboratorPermission: async () => "write",
    listThreads: async () => ({ status: "ok" as const, threads: [], notes: [] }),
  } as unknown as VcsProvider;
  try {
    state.initializeCommandCutoff({
      repo: ref.repo,
      number: ref.number,
      since: time,
      since_id: "0",
      after_id: "0",
    });
    await processPrCommands({
      post: true,
      expectedBotLogin: "revu[bot]",
      ref,
      state,
      vcs,
      review: async () => ({}),
      acquireReviewLease: () => true,
      fix: async () => ({
        status: "failed",
        reply: "publication receipt failed",
        cost_complete: false,
      }),
    });
    expect(replies).toEqual(["publication receipt failed"]);
    expect(reactions).toEqual(["1:eyes", "1:confused"]);
    expect(
      (state as unknown as { db: Database }).db
        .query("SELECT status, claim_token, reply, acked_at FROM pr_commands WHERE comment_id = ?")
        .get("1"),
    ).toEqual({
      status: "failed",
      claim_token: null,
      reply: "publication receipt failed\n\n<!-- revu:command-reply:1 -->",
      acked_at: expect.any(String),
    });
  } finally {
    state.close();
  }
});

test("enabled fixes use publication receipts, callbacks, budgets, and safe failures", async () => {
  const disabled = fixture([comment("1", "@revu fix")], time);
  disabled.opts.state.getPrCommandFixPublication = () => {
    throw new Error("must not read");
  };
  await processPrCommands(disabled.opts);
  expect(disabled.replies).toEqual(["No open revu findings."]);

  const disabledBudget = fixture([comment("9", "@revu fix")], time, false);
  disabledBudget.opts.state.getPrCommandFixPublication = () => {
    throw new Error("must not read");
  };
  await processPrCommands(disabledBudget.opts);
  expect(disabledBudget.replies).toEqual(["No open revu findings."]);

  const hit = fixture([comment("2", "@revu fix")], time);
  let hitCalls = 0;
  hit.opts.state.getPrCommandFixPublication = (input) => {
    expect(input).toMatchObject({ repo: ref.repo, pr: ref.number, comment_id: "2" });
    expect(input.claim_token).toEqual(expect.any(String));
    return { branch: "revu/fix/2", commit: "a".repeat(40) };
  };
  hit.opts.fix = async () => {
    hitCalls += 1;
    return {
      status: "completed",
      reply: "ignored",
      branch: "revu/fix/2",
      commit_sha: "a".repeat(40),
      cost_complete: true,
    };
  };
  await processPrCommands(hit.opts);
  expect(hitCalls).toBe(1);
  expect(hit.replies).toEqual([`Fix published on branch revu/fix/2 at commit ${"a".repeat(40)}.`]);

  const miss = fixture([comment("3", "@revu fix")], time);
  const intents: { comment_id: string; claim_token: string; created_at: string }[] = [];
  miss.opts.fix = async (intent) => {
    intents.push(intent);
    return {
      status: "completed",
      reply: "ignored",
      branch: "revu/fix/3",
      commit_sha: "b".repeat(40),
      cost_usd: 0.000035,
      cost_complete: false,
    };
  };
  await processPrCommands(miss.opts);
  expect(intents).toHaveLength(1);
  expect(intents[0]).toMatchObject({ comment_id: "3", claim_token: expect.any(String), created_at: time });
  expect(miss.replies).toEqual([
    `Fix published on branch revu/fix/3 at commit ${"b".repeat(40)}.\n\nCost: ≥ $0.000035`,
  ]);

  for (const [id, status] of [
    ["4", "completed"],
    ["5", "failed"],
    ["6", "refused"],
  ] as const) {
    const result = fixture([comment(id, "@revu fix")], time);
    result.opts.fix = async () => ({ status, reply: `${status} reply`, cost_complete: true });
    expect((await processPrCommands(result.opts)).status).toBe(status);
    expect(result.replies).toEqual([`${status} reply`]);
  }

  const gated = fixture([comment("7", "@revu fix")], time, false);
  let gatedCalls = 0;
  gated.opts.fix = async () => {
    gatedCalls += 1;
    return { status: "completed", reply: "ignored", cost_complete: true };
  };
  expect((await processPrCommands(gated.opts)).status).toBe("refused");
  expect(gatedCalls).toBe(0);

  const broken = fixture([comment("8", "@revu fix")], time);
  let brokenCalls = 0;
  broken.opts.state.getPrCommandFixPublication = () => {
    throw new Error("secret raw receipt error");
  };
  broken.opts.fix = async () => {
    brokenCalls += 1;
    return { status: "failed", reply: "ignored", cost_complete: true };
  };
  const brokenResult = await processPrCommands(broken.opts);
  expect(brokenResult.status).toBeUndefined();
  expect(brokenCalls).toBe(1);
  expect(broken.replies).toEqual([]);
  expect(broken.diagnostics).toEqual(["fix publication ref pending; claim retained"]);
});

test("budget refusal posts its terminal result", async () => {
  const refused = fixture([comment("1", "@revu review")], time, false);
  await processPrCommands(refused.opts);
  expect(refused.replies).toEqual(["Review budget is unavailable."]);
});

test("missing issue-comment capability is inert", async () => {
  const f = fixture([comment("1", "@revu review")], time);
  expect(await processPrCommands({ ...f.opts, vcs: {} as VcsProvider })).toEqual({
    reviewRan: false,
    status: "inert",
  });
});

test("self markers and terminal errors never spend silently", async () => {
  const self = fixture([comment("1", `@revu review\n<!-- revu:${"a".repeat(40)} -->`)], time);
  expect(await processPrCommands(self.opts)).toEqual({ reviewRan: false });
  expect(self.claims).toEqual([]);

  const failed = fixture([comment("2", "@revu review")], time);
  failed.opts.review = async () => {
    throw new Error("planned runs exceeded");
  };
  expect((await processPrCommands(failed.opts)).status).toBe("failed");
  expect(failed.replies).toEqual(["planned runs exceeded"]);
});

test("none denies without diagnostics while later members remain reachable", async () => {
  const outsider = {
    ...comment("1", "@revu fix"),
    author: { login: "outsider", type: "User" },
    author_association: "NONE",
    updated_at: "2026-09-19T00:01:00.000Z",
  };
  const member = { ...comment("2", "@revu review"), updated_at: "2026-09-19T00:02:00.000Z" };
  const f = fixture([outsider, member], time);
  f.opts.vcs.collaboratorPermission = async () => "none";
  await processPrCommands(f.opts);
  expect(f.claims).toEqual(["2"]);
  expect(f.diagnostics).toEqual([]);
  expect(f.cursors).toEqual([{ since: member.updated_at, since_id: "2" }]);
});

test("permission failure retains cursor and stops later members until recovery", async () => {
  const outsider = {
    ...comment("1", "@revu fix"),
    author: { login: "outsider", type: "User" },
    author_association: "NONE",
    updated_at: "2026-09-19T00:01:00.000Z",
  };
  const member = { ...comment("2", "@revu review"), updated_at: "2026-09-19T00:02:00.000Z" };
  const f = fixture([outsider, member], time);
  f.opts.vcs.collaboratorPermission = async () => {
    throw new Error("denied");
  };
  await processPrCommands(f.opts);
  expect(f.claims).toEqual([]);
  expect(f.cursors).toEqual([]);
  expect(f.diagnostics).toEqual(["permission check failed for outsider: denied"]);

  f.opts.vcs.collaboratorPermission = async () => "write";
  await processPrCommands(f.opts);
  expect(f.claims).toEqual(["1"]);
  expect(f.replies).toEqual(["No open revu findings."]);
  await processPrCommands(f.opts);
  expect(f.claims).toEqual(["1", "2"]);
});

test("missing permission retries same actor without advancing the cursor", async () => {
  const outsider = (id: string, updated_at: string) => ({
    ...comment(id, "@revu fix"),
    author: { login: "outsider", type: "User" },
    author_association: "NONE",
    updated_at,
  });
  const f = fixture(
    [outsider("1", "2026-09-19T00:01:00.000Z"), outsider("2", "2026-09-19T00:02:00.000Z")],
    time,
  );
  let checks = 0;
  f.opts.vcs.collaboratorPermission = (async () => (++checks === 1 ? undefined : "write")) as NonNullable<
    VcsProvider["collaboratorPermission"]
  >;

  await processPrCommands(f.opts);
  expect(checks).toBe(1);
  expect(f.claims).toEqual([]);
  expect(f.cursors).toEqual([]);
  expect(f.diagnostics).toEqual(["permission missing for outsider"]);

  await processPrCommands(f.opts);
  expect(f.claims).toEqual(["1"]);
  await processPrCommands(f.opts);
  expect(f.claims).toEqual(["1", "2"]);
  expect(f.replies).toEqual(["No open revu findings.", "No open revu findings."]);
});

const cursorCases = [
  ["cutoff", "advance"],
  ["not-command", "advance"],
  ["refused", "advance"],
  ["receipt", "advance"],
  ["inert", "keep"],
  ["lost", "keep"],
  ["aborted", "keep"],
  ["deferred", "keep"],
  ["not-due", "keep"],
  ["lookup-failed", "keep"],
] as const;

test("watermark CAS rejects a stale prefix without overwriting concurrent progress", async () => {
  const state = await StateDb.open(":memory:");
  try {
    const key = { repo: ref.repo, number: ref.number };
    const expected = { since: time, since_id: "0" };
    state.initializeCommandCutoff({ ...key, ...expected, after_id: "0" });
    expect(state.advanceCommandCursor({ ...key, since: time, since_id: "1", expected })).toBe(true);
    expect(state.advanceCommandCursor({ ...key, since: time, since_id: "2", expected })).toBe(false);
    expect(state.getPrState(ref.repo, ref.number)?.commands_since_id).toBe("1");
  } finally {
    state.close();
  }
});

test("cursor cases exhaust the lifecycle table", () => {
  expect<string[]>(cursorCases.map(([kind]) => kind).sort()).toEqual(Object.keys(POLL_CURSOR_TABLE).sort());
});

for (const [kind, cursor] of cursorCases) {
  test(`poll cursor ${kind}: ${cursor}`, async () => {
    expect(pollCommentOutcome(kind, {}).cursor).toBe(cursor);
    const candidate = comment("1", "@revu ignore");
    const f = fixture([candidate, comment("2", "@revu ignore")], time, true, kind === "cutoff" ? "1" : "0");
    if (kind === "not-command") candidate.body = "noise";
    if (kind === "refused") candidate.author.type = "Bot";
    if (kind === "receipt")
      f.opts.claimCommand = (input) => {
        f.opts.state.claimPrCommand(input);
        return false;
      };
    if (kind === "inert") f.opts.dryRun = true;
    if (kind === "lost") f.opts.ownsCommand = () => false;
    if (kind === "aborted") f.opts.signal = AbortSignal.abort();
    if (kind === "deferred" || kind === "not-due") f.opts.claimCommand = () => false;
    if (kind === "not-due")
      f.opts.state.getCommandWebhook = () =>
        ({
          status: "deferred",
          acknowledged_at: time,
          retry_phase: "execution",
          worker_owner: null,
          next_attempt_at: "2099-01-01T00:00:00.000Z",
        }) as WebhookDelivery;
    if (kind === "lookup-failed") {
      candidate.author_association = "NONE";
      f.opts.vcs.collaboratorPermission = async () => {
        throw new Error("transient");
      };
    }
    await processPrCommands(f.opts);
    expect(f.cursors.length > 0).toBe(cursor === "advance");
    if (cursor === "keep") expect(f.claims).toEqual([]);
  });
}

for (const phase of [
  "reaction-loss",
  "dispatch-deferred",
  "admission-released",
  "claimed-recovery",
] as const) {
  test(`post-claim cursor classification: ${phase}`, async () => {
    const f = fixture([comment("1", "@revu review"), comment("2", "@revu ignore")], time);
    if (phase === "reaction-loss") f.opts.state.renewPrCommand = () => false;
    if (phase === "dispatch-deferred")
      f.opts.review = async () => {
        throw new CommandDispatchDeferredError();
      };
    if (phase === "admission-released")
      f.opts.review = async () => {
        throw new SubscriptionAdmissionDeferredError({
          classification: "known",
          resetsAt: Date.now() + 3600000,
        });
      };
    if (phase === "claimed-recovery") {
      // Fix publication recovery keeps a durable claimed receipt, without terminal status.
      f.opts.vcs.listIssueComments = async () => [comment("1", "@revu fix")];
      f.opts.fix = async () => ({ status: "failed", reply: "pending", cost_complete: true });
      f.opts.state.getPrCommandFixPublication = () => ({ branch: "fix/recorded", commit: head });
      f.opts.vcs.createRef = async () => {
        throw new Error("transient");
      };
    }
    await processPrCommands(f.opts);
    expect(f.cursors.length > 0).toBe(phase === "claimed-recovery");
    expect(f.claims).not.toContain("2");
  });
}

test("abort during permission lookup preserves the durable watermark and retries exactly once", async () => {
  const state = await StateDb.open(":memory:");
  const pending = controlledWork<"write">();
  const started = controlledWork();
  const controller = new AbortController();
  const candidate = {
    ...comment("1", "@revu ignore"),
    author: { login: "collaborator", type: "User" },
    author_association: "NONE",
  };
  const f = fixture([candidate, comment("2", "@revu ignore")], time);
  f.opts.state = state;
  f.opts.ownsCommand = () => !controller.signal.aborted;
  f.opts.vcs.collaboratorPermission = async () => {
    started.resolve();
    return pending.promise;
  };
  state.initializeCommandCutoff({
    repo: ref.repo,
    number: ref.number,
    since: time,
    since_id: "0",
    after_id: "0",
  });
  const watermark = () => {
    const row = state.getPrState(ref.repo, ref.number);
    return [row?.commands_since, row?.commands_since_id];
  };
  try {
    const before = watermark();
    const first = processPrCommands(f.opts);
    await started.promise;
    controller.abort();
    pending.resolve("write");
    await first;
    expect(watermark()).toEqual(before);
    expect(state.getPrCommand({ repo: ref.repo, pr: ref.number, comment_id: "1" })).toBeNull();
    expect(state.getPrCommand({ repo: ref.repo, pr: ref.number, comment_id: "2" })).toBeNull();
    f.opts.ownsCommand = () => true;
    f.opts.vcs.collaboratorPermission = async () => "write";
    await processPrCommands(f.opts);
    await processPrCommands(f.opts);
    const raw = (state as unknown as { db: Database }).db;
    expect(raw.query("SELECT count(*) AS n FROM pr_commands WHERE comment_id = '1'").get()).toEqual({ n: 1 });
    expect(state.getPrCommand({ repo: ref.repo, pr: ref.number, comment_id: "1" })?.status).toBe("completed");
  } finally {
    state.close();
  }
});

test("real StateDb progresses, overlaps ties, interrupts claims, and persists run ids", async () => {
  const state = await StateDb.open(":memory:");
  const reactions: string[] = [];
  const replies: string[] = [];
  let comments: IssueComment[] = [];
  const vcs = {
    listIssueComments: async (_ref: PrInfo, options?: { since?: string }) => {
      const since = options?.since;
      return since ? comments.filter((item) => item.updated_at >= since) : comments;
    },
    postIssueComment: async (_ref: PrInfo, body: string) => {
      replies.push(body.replace(/\n\n<!-- revu:command-reply:[^>]+ -->$/, ""));
      return comment("reply", body);
    },
    addIssueCommentReaction: async (_ref: PrInfo, id: string, reaction: string) => {
      reactions.push(`${id}:${reaction}`);
    },
    listIssueCommentReactions: async () => [],
    deleteIssueCommentReaction: async () => "deleted",
    collaboratorPermission: async () => "write",
    listThreads: async () => ({ status: "ok" as const, threads: [], notes: [] }),
  } as unknown as VcsProvider;
  const run = (review: CommandExecutorOptions["review"] = async () => ({})) =>
    processPrCommands({
      post: true,
      expectedBotLogin: "revu[bot]",
      ref,
      state,
      vcs,
      review,
      canSpend: () => true,
      acquireReviewLease: () => true,
    });
  try {
    state.initializeCommandCutoff({
      repo: ref.repo,
      number: ref.number,
      since: time,
      since_id: "0",
      after_id: "0",
    });
    comments = Array.from({ length: 101 }, (_, index) => ({
      ...comment(String(index + 1), index === 100 ? "@revu fix" : "noise"),
      updated_at: `2026-09-${String(20 + Math.floor(index / 24)).padStart(2, "0")}T${String(index % 24).padStart(2, "0")}:00:00.000Z`,
    }));
    await run();
    expect(replies).toEqual([]);
    await run();
    expect(replies).toEqual(["No open revu findings."]);

    const tie = "2026-09-30T00:00:00.000Z";
    comments = [
      { ...comment("102", "@revu fix"), updated_at: tie },
      { ...comment("103", "@revu fix"), updated_at: tie },
    ];
    await run();
    await run();
    expect(replies).toEqual(["No open revu findings.", "No open revu findings.", "No open revu findings."]);

    const raw = (state as unknown as { db: Database }).db;
    state.claimPrCommand({
      repo: ref.repo,
      pr: ref.number,
      comment_id: "claimed",
      command: "review",
      actor: "member",
      target_head: head,
      body_digest: "b".repeat(64),
      created_at: time,
      claim_token: "legacy-token",
    });
    raw.run("UPDATE pr_commands SET claimed_at = NULL WHERE comment_id = ?", ["claimed"]);
    comments = [];
    let reviewed = false;
    await run(async () => {
      reviewed = true;
      return {};
    });
    expect(reviewed).toBe(false);
    expect(reactions).toContain("claimed:confused");
    expect(
      raw.query("SELECT status, acked_at FROM pr_commands WHERE comment_id = ?").get("claimed"),
    ).toMatchObject({
      status: "failed",
      acked_at: expect.any(String),
    });

    comments = [{ ...comment("104", "@revu review"), updated_at: "2026-10-01T00:00:00.000Z" }];
    await run(async () => ({ runId: "run-command" }));
    expect(raw.query("SELECT run_id FROM pr_commands WHERE comment_id = ?").get("104")).toEqual({
      run_id: "run-command",
    });
  } finally {
    state.close();
  }
});

test("overlapping polls leave a fresh command lease alone", async () => {
  const state = await StateDb.open(":memory:");
  const reactions: string[] = [];
  let reviewCalls = 0;
  let start!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const vcs = {
    listIssueComments: async () => [comment("1", "@revu review")],
    postIssueComment: async (_ref: PrInfo, body: string) => comment("reply", body),
    addIssueCommentReaction: async (_ref: PrInfo, id: string, reaction: string) => {
      reactions.push(`${id}:${reaction}`);
    },
    listIssueCommentReactions: async () => [],
    deleteIssueCommentReaction: async () => "deleted",
    collaboratorPermission: async () => "write",
    listThreads: async () => ({ status: "ok" as const, threads: [], notes: [] }),
  } as unknown as VcsProvider;
  const opts = {
    post: true,
    expectedBotLogin: "revu[bot]",
    ref,
    state,
    vcs,
    canSpend: () => true,
    acquireReviewLease: () => true,
    review: async () => {
      reviewCalls += 1;
      start();
      await blocked;
      return {};
    },
  } satisfies CommandExecutorOptions;
  try {
    state.initializeCommandCutoff({
      repo: ref.repo,
      number: ref.number,
      since: time,
      since_id: "0",
      after_id: "0",
    });
    const first = processPrCommands(opts);
    await started;
    await processPrCommands({
      ...opts,
      review: async () => {
        throw new Error("should not run");
      },
    });
    expect(reviewCalls).toBe(1);
    expect(reactions).toEqual(["1:eyes"]);
    release();
    await first;
    expect(reactions).toEqual(["1:eyes"]);
    expect(state.listPendingPrCommands(ref.repo, ref.number)).toEqual([]);
  } finally {
    state.close();
  }
});

test("stale and legacy claims recover while fresh claims do not rerun", async () => {
  const state = await StateDb.open(":memory:");
  const raw = (state as unknown as { db: Database }).db;
  const reactions: string[] = [];
  let reviewCalls = 0;
  let fixCalls = 0;
  const diagnostics: string[] = [];
  const vcs = {
    listIssueComments: async () => [],
    postIssueComment: async (_ref: PrInfo, body: string) => comment("reply", body),
    addIssueCommentReaction: async (_ref: PrInfo, id: string, reaction: string) => {
      reactions.push(`${id}:${reaction}`);
    },
    listIssueCommentReactions: async () => [],
    deleteIssueCommentReaction: async () => "deleted",
    collaboratorPermission: async () => "write",
    listThreads: async () => ({ status: "ok" as const, threads: [], notes: [] }),
    createRef: async (_repo: string, _branch: string, sha: string) => ({
      status: "created" as const,
      sha: sha.toUpperCase(),
    }),
  } as unknown as VcsProvider;
  const claim = (id: string, command = "review") =>
    state.claimPrCommand({
      repo: ref.repo,
      pr: ref.number,
      comment_id: id,
      command,
      actor: "member",
      target_head: head,
      body_digest: "b".repeat(64),
      created_at: time,
      claim_token: `token-${id}`,
    });
  try {
    state.initializeCommandCutoff({
      repo: ref.repo,
      number: ref.number,
      since: time,
      since_id: "0",
      after_id: "0",
    });
    expect(claim("fresh")).toBe(true);
    expect(claim("expired")).toBe(true);
    expect(claim("legacy", "fix")).toBe(true);
    expect(claim("42", "fix")).toBe(true);
    expect(claim("43", "fix")).toBe(true);
    expect(
      state.markPrCommandDispatched({
        prepared_head: "a".repeat(40),
        repo: ref.repo,
        pr: ref.number,
        comment_id: "42",
        claim_token: "token-42",
        now: time,
      }),
    ).toBe(true);
    raw.run("UPDATE pr_commands SET claimed_at = ? WHERE comment_id = ?", ["2000-01-01T00:00:00.000Z", "43"]);
    expect(
      state.recordPrCommandFixPublication({
        repo: ref.repo,
        pr: ref.number,
        comment_id: "42",
        claim_token: "token-42",
        fix_branch: "revu/fix/1/receipt",
        fix_commit: "c".repeat(40),
      }),
    ).toBe(true);
    raw.run("UPDATE pr_commands SET claimed_at = ? WHERE comment_id = ?", ["2000-01-01T00:00:00.000Z", "42"]);
    expect(
      state.getPrCommandFixPublication({
        repo: ref.repo,
        pr: ref.number,
        comment_id: "42",
        claim_token: "token-42",
      }),
    ).toEqual({ branch: "revu/fix/1/receipt", commit: "c".repeat(40) });
    raw.run("UPDATE pr_commands SET claimed_at = ? WHERE comment_id = ?", [
      "2000-01-01T00:00:00.000Z",
      "expired",
    ]);
    raw.run("UPDATE pr_commands SET claim_token = NULL, claimed_at = NULL WHERE comment_id = ?", ["legacy"]);
    const getPublication = state.getPrCommandFixPublication;
    state.getPrCommandFixPublication = (input) => {
      if (input.comment_id === "43") throw new Error("receipt read failed");
      return getPublication.call(state, input);
    };
    await processPrCommands({
      post: true,
      expectedBotLogin: "revu[bot]",
      ref,
      state,
      vcs,
      canSpend: () => true,
      acquireReviewLease: () => true,
      onDiagnostic: (message) => diagnostics.push(message),
      review: async () => {
        reviewCalls += 1;
        return {};
      },
      fix: async () => {
        fixCalls++;
        throw new Error("should not run");
      },
    });
    expect(reviewCalls).toBe(0);
    expect(fixCalls).toBe(0);
    expect(reactions).toEqual(expect.arrayContaining(["42:+1", "expired:confused", "legacy:confused"]));
    expect(reactions).toContain("43:confused");
    expect(
      raw.query("SELECT comment_id, status, result, acked_at FROM pr_commands ORDER BY comment_id").all(),
    ).toEqual([
      expect.objectContaining({
        comment_id: "42",
        status: "completed",
        result: `Fix published on branch revu/fix/1/receipt at commit ${"c".repeat(40)}.`,
        acked_at: expect.any(String),
      }),
      expect.objectContaining({ comment_id: "43", status: "failed", acked_at: expect.any(String) }),
      expect.objectContaining({ comment_id: "expired", status: "failed", acked_at: expect.any(String) }),
      expect.objectContaining({ comment_id: "fresh", status: "claimed", acked_at: null }),
      expect.objectContaining({ comment_id: "legacy", status: "failed", acked_at: expect.any(String) }),
    ]);
    expect(
      raw
        .query("SELECT status, claim_token, result, acked_at FROM pr_commands WHERE comment_id = ?")
        .get("43"),
    ).toEqual({
      status: "failed",
      claim_token: null,
      result:
        "Fix publication evidence unavailable after 24h; inspect the recorded branch/commit before retrying.",
      acked_at: expect.any(String),
    });
    expect(diagnostics).toEqual([]);
  } finally {
    state.close();
  }
});

// biome-ignore format: table-driven recovery assertions remain compact.
test("stale fix publication receipts classify ref recovery outcomes", async () => {
  const commit = "c".repeat(40);
  const recent = () => new Date(Date.now() - 11 * 60_000).toISOString();
  const expired = () => new Date(Date.now() - 25 * 60 * 60_000).toISOString();
  const cases = [
    {
      name: "created ref with mismatched SHA",
      createRef: async () => ({ status: "created" as const, sha: "d".repeat(40) }),
      claimedAt: recent,
      status: "failed",
      result: "Fix publication ref conflict.",
    },
    {
      name: "existing ref with mismatched SHA",
      createRef: async () => ({ status: "exists" as const, sha: "d".repeat(40) }),
      claimedAt: recent,
      status: "failed",
      result: "Fix publication ref conflict.",
    },
    {
      name: "conflict error",
      createRef: async () => {
        throw new Error("branch ref conflict: revu/fix/1/receipt");
      },
      claimedAt: recent,
      status: "failed",
      result: "Fix publication ref conflict.",
    },
    {
      name: "recent unavailable ref",
      createRef: async () => {
        throw new Error("502 unavailable branch pr-409-receipt");
      },
      claimedAt: recent,
      status: "claimed",
      result: null,
    },
    { name: "recent missing createRef", createRef: undefined, claimedAt: recent, status: "claimed", result: null },
    {
      name: "expired unavailable ref",
      createRef: async () => {
        throw new Error("502 unavailable branch pr-409-receipt");
      },
      claimedAt: expired,
      status: "failed",
      result: "Fix publication could not be completed.",
    },
  ] as const;

  for (const scenario of cases) {
    const state = await StateDb.open(":memory:");
    const raw = (state as unknown as { db: Database }).db;
    const reactions: string[] = [];
    const replies: string[] = [];
    const diagnostics: string[] = [];
    let fixCalls = 0;
    try {
      state.initializeCommandCutoff({ repo: ref.repo, number: ref.number, since: time, since_id: "0", after_id: "0" });
      expect(state.claimPrCommand({ repo: ref.repo, pr: ref.number, comment_id: "1", command: "fix", actor: "member", target_head: head, body_digest: "b".repeat(64), created_at: time, claim_token: "token-1" })).toBe(true);
      expect(state.markPrCommandDispatched({ prepared_head: "a".repeat(40), repo: ref.repo, pr: ref.number, comment_id: "1", claim_token: "token-1", now: time })).toBe(true);
      expect(state.recordPrCommandFixPublication({ repo: ref.repo, pr: ref.number, comment_id: "1", claim_token: "token-1", fix_branch: "revu/fix/1/receipt", fix_commit: commit })).toBe(true);
      raw.run("UPDATE pr_commands SET claimed_at = ? WHERE comment_id = ?", [scenario.claimedAt(), "1"]);
      const vcs = {
        listIssueComments: async () => [],
        postIssueComment: async (_ref: PrInfo, body: string) => { replies.push(body.replace(/\n\n<!-- revu:command-reply:[^>]+ -->$/, "")); return comment("reply", body); },
        addIssueCommentReaction: async (_ref: PrInfo, id: string, reaction: string) => { reactions.push(`${id}:${reaction}`); },
        listIssueCommentReactions: async () => [],
    deleteIssueCommentReaction: async () => "deleted",
    collaboratorPermission: async () => "write",
        listThreads: async () => ({ status: "ok" as const, threads: [], notes: [] }),
        createRef: scenario.createRef,
      } as unknown as VcsProvider;

      await processPrCommands({
        post: true,
        expectedBotLogin: "revu[bot]",
        ref,
        state,
        vcs,
        review: async () => ({}),
        canSpend: () => true,
        acquireReviewLease: () => true,
        fix: async () => { fixCalls++; return { status: "failed", reply: "must not run", cost_complete: true }; },
        onDiagnostic: (message) => diagnostics.push(message),
      });

      expect(fixCalls).toBe(0);
      if (scenario.status === "failed") {
        expect(raw.query("SELECT status, claim_token, result, acked_at FROM pr_commands WHERE comment_id = ?").get("1")).toEqual({ status: "failed", claim_token: null, result: scenario.result, acked_at: expect.any(String) });
        expect(reactions).toEqual(["1:confused"]);
        expect(replies).toEqual([scenario.result]);
        expect(diagnostics).toEqual([]);
      } else {
        expect(raw.query("SELECT status, claim_token, result, acked_at FROM pr_commands WHERE comment_id = ?").get("1")).toEqual({ status: "claimed", claim_token: "token-1", result: null, acked_at: null });
        expect(reactions).toEqual([]);
        expect(replies).toEqual([]);
        expect(diagnostics).toEqual(["fix publication ref unavailable; claim retained"]);
      }
    } finally {
      state.close();
    }
  }
});

// biome-ignore format: receipt recovery setup remains compact.
test("post-fix publication receipts survive a stale command recovery without rerunning the fixer", async () => {
  const state = await StateDb.open(":memory:");
  const raw = (state as unknown as { db: Database }).db;
  const commit = "c".repeat(40);
  const published = `Fix published on branch revu/fix/1/receipt at commit ${commit}.`;
  const reactions: string[] = [];
  const replies: string[] = [];
  const diagnostics: string[] = [];
  let fixCalls = 0;
  let createRefCalls = 0;
  let recover = false;
  let listComments = true;
  const vcs = {
    listIssueComments: async () => (listComments ? [comment("1", "@revu fix")] : []),
    postIssueComment: async (_ref: PrInfo, body: string) => { replies.push(body.replace(/\n\n<!-- revu:command-reply:[^>]+ -->$/, "")); return comment("reply", body); },
    addIssueCommentReaction: async (_ref: PrInfo, id: string, reaction: string) => { reactions.push(`${id}:${reaction}`); },
    listIssueCommentReactions: async () => [],
    deleteIssueCommentReaction: async () => "deleted",
    collaboratorPermission: async () => "write",
    listThreads: async () => ({ status: "ok" as const, threads: [], notes: [] }),
    createRef: async () => {
      createRefCalls++;
      if (!recover) throw new Error("502 unavailable branch pr-409-receipt");
      return { status: "exists" as const, sha: commit };
    },
  } as unknown as VcsProvider;
  try {
    state.initializeCommandCutoff({
      repo: ref.repo,
      number: ref.number,
      since: time,
      since_id: "0",
      after_id: "0",
    });
    const run = () => processPrCommands({
      post: true,
      expectedBotLogin: "revu[bot]",
      ref,
      state,
      vcs,
      review: async () => ({}),
      canSpend: () => true,
      acquireReviewLease: () => true,
      fix: async (input) => {
        fixCalls++;
        expect(state.markPrCommandDispatched({ prepared_head: "a".repeat(40), repo: ref.repo, pr: ref.number, comment_id: input.comment_id, claim_token: input.claim_token, now: time })).toBe(true);
        expect(state.recordPrCommandFixPublication({ repo: ref.repo, pr: ref.number, comment_id: input.comment_id, claim_token: input.claim_token, fix_branch: "revu/fix/1/receipt", fix_commit: commit })).toBe(true);
        return { status: "failed", reply: "publication interrupted", cost_complete: true };
      },
      onDiagnostic: (message) => diagnostics.push(message),
    });

    await run();
    expect(fixCalls).toBe(1);
    expect(createRefCalls).toBe(0);
    expect(reactions).toEqual(["1:eyes"]);
    expect(replies).toEqual([]);
    expect(raw.query("SELECT status, claim_token, result FROM pr_commands WHERE comment_id = ?").get("1")).toEqual({ status: "claimed", claim_token: expect.any(String), result: null });

    raw.run("UPDATE pr_commands SET claimed_at = ? WHERE comment_id = ?", [new Date(Date.now() - 11 * 60_000).toISOString(), "1"]);
    listComments = false;
    recover = true;
    await run();
    expect(fixCalls).toBe(1);
    expect(createRefCalls).toBe(1);
    expect(reactions).toEqual(["1:eyes", "1:+1"]);
    expect(replies).toEqual([published]);
    expect(diagnostics).toEqual(["fix publication ref pending; claim retained"]);
    expect(raw.query("SELECT status, claim_token, result, acked_at FROM pr_commands WHERE comment_id = ?").get("1")).toEqual({ status: "completed", claim_token: null, result: published, acked_at: expect.any(String) });
  } finally {
    state.close();
  }
});

test("replaced claim token suppresses late owner terminal side effects", async () => {
  const state = await StateDb.open(":memory:");
  const raw = (state as unknown as { db: Database }).db;
  const reactions: string[] = [];
  let start!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const vcs = {
    listIssueComments: async () => [comment("1", "@revu review")],
    postIssueComment: async (_ref: PrInfo, body: string) => comment("reply", body),
    addIssueCommentReaction: async (_ref: PrInfo, id: string, reaction: string) => {
      reactions.push(`${id}:${reaction}`);
    },
    listIssueCommentReactions: async () => [],
    deleteIssueCommentReaction: async () => "deleted",
    collaboratorPermission: async () => "write",
    listThreads: async () => ({ status: "ok" as const, threads: [], notes: [] }),
  } as unknown as VcsProvider;
  try {
    state.initializeCommandCutoff({
      repo: ref.repo,
      number: ref.number,
      since: time,
      since_id: "0",
      after_id: "0",
    });
    const running = processPrCommands({
      post: true,
      expectedBotLogin: "revu[bot]",
      ref,
      state,
      vcs,
      canSpend: () => true,
      acquireReviewLease: () => true,
      review: async () => {
        start();
        await blocked;
        return {};
      },
    });
    await started;
    raw.run("UPDATE pr_commands SET claim_token = ? WHERE comment_id = ?", ["replacement", "1"]);
    release();
    await running;
    expect(reactions).toEqual(["1:eyes"]);
    expect(
      raw.query("SELECT status, claim_token, result FROM pr_commands WHERE comment_id = ?").get("1"),
    ).toEqual({
      status: "claimed",
      claim_token: "replacement",
      result: null,
    });
  } finally {
    state.close();
  }
});

test("terminal replies retry before acknowledgement and cleanup", async () => {
  const state = await StateDb.open(":memory:");
  const raw = (state as unknown as { db: Database }).db;
  const reactions: string[] = [];
  const replies: string[] = [];
  let failPost = true;
  const vcs = {
    listIssueComments: async () => [comment("1", "@revu fix")],
    postIssueComment: async (_ref: PrInfo, body: string) => {
      replies.push(body.replace(/\n\n<!-- revu:command-reply:[^>]+ -->$/, ""));
      if (failPost) {
        failPost = false;
        throw new Error("temporary post failure");
      }
      return comment("reply", body);
    },
    addIssueCommentReaction: async (_ref: PrInfo, id: string, reaction: string) => {
      reactions.push(`${id}:${reaction}`);
    },
    listIssueCommentReactions: async () => [],
    deleteIssueCommentReaction: async () => "deleted",
    collaboratorPermission: async () => "write",
    listThreads: async () => ({ status: "ok" as const, threads: [], notes: [] }),
  } as unknown as VcsProvider;
  try {
    state.initializeCommandCutoff({
      repo: ref.repo,
      number: ref.number,
      since: time,
      since_id: "0",
      after_id: "0",
    });
    const run = () =>
      processPrCommands({
        post: true,
        expectedBotLogin: "revu[bot]",
        ref,
        state,
        vcs,
        review: async () => ({}),
        canSpend: () => true,
        acquireReviewLease: () => true,
      });
    await run();
    expect(reactions).toEqual(["1:eyes"]);
    expect(
      raw.query("SELECT reply, reply_posted_at, acked_at FROM pr_commands WHERE comment_id = ?").get("1"),
    ).toEqual({
      reply: "No open revu findings.\n\n<!-- revu:command-reply:1 -->",
      reply_posted_at: null,
      acked_at: null,
    });
    raw.run("UPDATE pr_commands SET next_delivery_at = NULL WHERE comment_id = '1'");
    await run();
    expect(replies).toEqual(["No open revu findings.", "No open revu findings."]);
    expect(reactions).toEqual(["1:eyes", "1:+1"]);
    expect(raw.query("SELECT reply_posted_at FROM pr_commands WHERE comment_id = ?").get("1")).toEqual({
      reply_posted_at: expect.any(String),
    });
    await run();
    expect(replies).toHaveLength(2);
  } finally {
    state.close();
  }
});
