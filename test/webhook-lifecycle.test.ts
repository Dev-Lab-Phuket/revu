import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import {
  addCommandEyes,
  completeCommandReactions,
  removeCommandEyes,
} from "../src/feedback/command-reactions.ts";
import { StateDb } from "../src/state/db.ts";
import type { VcsProvider } from "../src/vcs/provider.ts";
import {
  COMMAND_PUBLICATION_TABLE,
  COMMAND_SPEND_TABLE,
  EFFECT_RETRY_TABLE,
  POLL_DISPATCH_TABLE,
  type QueueEvent,
  REACTION_RECONCILIATION_TABLE,
  WEBHOOK_DEFERRAL_TABLE,
  assertReactionReconciliation,
  classifyWebhookResume,
  commandStartFailure,
  compositePhase,
  effectPolicy,
  eyesCleanupPolicy,
  isSpendCandidate,
  pollClaimAllowed,
  pollDispatchPolicy,
  reactionDeletionPolicy,
  receiptDeliveryStart,
  receiptTransition,
  retryDelay,
  spendWinner,
  transitionDelivery,
  webhookClaimFence,
  webhookDeferredReason,
} from "../src/webhook/lifecycle.ts";
import type { WebhookDelivery } from "../src/webhook/types.ts";

afterEach(() => setSystemTime());

const at = "2026-10-31T00:00:00.000Z";
function row(overrides: Partial<WebhookDelivery> = {}): WebhookDelivery {
  return {
    delivery_id: "d",
    repo: "o/r",
    pr: 1,
    comment_id: "123",
    event: "issue_comment",
    actor: "owner",
    command: "review",
    body_digest: "a".repeat(64),
    created_at: at,
    received_at: at,
    updated_at: at,
    status: "running",
    attempts: 1,
    claim_generation: 1,
    claim_lane: "execution",
    next_attempt_at: null,
    last_error: null,
    worker_owner: "owner",
    retry_phase: "execution",
    acknowledged_at: at,
    acknowledged_head: "b".repeat(40),
    command_claim_token: null,
    spend_blocked_by: null,
    dispatched_at: null,
    ...overrides,
  };
}
for (const [acknowledged_at, dispatched_at, reason] of [
  [null, null, "authorization_retry"],
  [at, null, "execution_retry"],
  [at, at, "cleanup_retry"],
] as const) {
  test(`legacy deferred reason: ${reason}`, () => {
    expect(webhookDeferredReason(row({ retry_phase: null, acknowledged_at, dispatched_at }))).toBe(reason);
  });
}

for (const phase of ["execution", "metadata"] as const) {
  test(`execution retry classification survives settlement: ${phase}`, () => {
    const d = row({ retry_phase: phase });
    expect(classifyWebhookResume(d, null).phase).toBe(phase);
    expect(transitionDelivery({ delivery: d }, { type: "settle" }, at).phase).toBe(phase);
    expect(webhookDeferredReason(d)).toBe(WEBHOOK_DEFERRAL_TABLE[phase].reason);
    expect(commandStartFailure(phase).includes("PR metadata unavailable")).toBe(phase === "metadata");
    expect(pollDispatchPolicy({ ...d, status: "deferred", worker_owner: null }, at)).toBe("dispatch");
    expect(
      transitionDelivery(
        { delivery: { ...d, attempts: 5, retry_phase: "execution" } },
        { type: "defer", phase: "metadata" },
        at,
      ),
    ).toMatchObject({
      phase: "metadata",
      attempts: 1,
      next_attempt_at: new Date(Date.parse(at) + 30_000).toISOString(),
    });
  });
}

for (const [retry_phase, dispatched_at, receiptStatus, phase] of [
  ["execution", null, null, "metadata"],
  ["metadata", null, null, "metadata"],
  ["cleanup", null, null, "cleanup"],
  ["execution", at, "claimed", "cleanup"],
  ["execution", null, "failed", "cleanup"],
] as const) {
  test(`metadata read failure respects composite precedence: ${retry_phase}/${dispatched_at}/${receiptStatus}`, () => {
    const delivery = row({ retry_phase, dispatched_at, attempts: 4 });
    const next = transitionDelivery({ delivery, receiptStatus }, { type: "defer", phase: "metadata" }, at);
    expect(next).toMatchObject({ phase, attempts: retry_phase === phase ? 4 : 1 });
  });
}

for (const retry_phase of [null, "authorization", "execution", "metadata", "cleanup"] as const) {
  for (const acknowledged_at of [null, at]) {
    for (const dispatched_at of [null, at]) {
      for (const receiptStatus of [null, "claimed", "completed", "refused", "failed"] as const) {
        test(`evidence-free deferral classifies ${retry_phase}/${acknowledged_at}/${dispatched_at}/${receiptStatus}`, () => {
          const delivery = row({ retry_phase, acknowledged_at, dispatched_at, attempts: 4 });
          const phase = classifyWebhookResume(delivery, receiptStatus).phase;
          if (!acknowledged_at && dispatched_at) {
            expect(() => transitionDelivery({ delivery, receiptStatus }, { type: "defer" }, at)).toThrow(
              "Dispatched execution cannot be replayed",
            );
            return;
          }
          const next = transitionDelivery({ delivery, receiptStatus }, { type: "defer" }, at);
          const attempts = retry_phase === phase ? 4 : 1;
          expect(next).toMatchObject({
            status: "deferred",
            phase,
            attempts,
            next_attempt_at: new Date(
              Date.parse(at) + retryDelay(WEBHOOK_DEFERRAL_TABLE[phase].policy, attempts),
            ).toISOString(),
          });
          if (phase === "metadata") expect(next.error).toBe(WEBHOOK_DEFERRAL_TABLE.metadata.code);
        });
      }
    }
  }
}

for (const status of Object.keys(POLL_DISPATCH_TABLE) as WebhookDelivery["status"][]) {
  for (const dispatched_at of [null, at]) {
    for (const history of ["authorization", "execution", "cleanup"] as const) {
      test(`composite phase: ${status}/${history}/receipt dispatch ${dispatched_at}`, () => {
        const finished = ["observed", "done", "cancelled", "untrusted", "superseded", "expired"].includes(
          status,
        );
        for (const bound of [false, true]) {
          const d = row({
            status,
            retry_phase: history,
            acknowledged_at: history === "authorization" ? null : at,
            dispatched_at: null,
            command_claim_token: bound ? "claim" : null,
          });
          const expected = dispatched_at
            ? "dispatched"
            : finished || !bound
              ? "execution"
              : history === "cleanup"
                ? "cleanup"
                : history === "authorization"
                  ? "authorization"
                  : "execution";
          expect(compositePhase(d, { status: "claimed", claim_token: "claim", dispatched_at })).toBe(
            expected,
          );
          expect(
            compositePhase(d, {
              status: "claimed",
              claim_token: "claim",
              fix_branch: "revu/fix/1/claim",
              fix_commit: "c".repeat(40),
            }),
          ).toBe("dispatched");
          expect(compositePhase(d, { status: "failed" })).toBe("reply-pending");
          expect(compositePhase(d, { status: "completed", reply_posted_at: at })).toBe("reply-confirmed");
        }
      });
    }
  }
}

for (const receiptStatus of [null, "claimed", "completed", "refused", "failed"] as const) {
  test(`execution claim routes ${receiptStatus ?? "absent"} receipt through lifecycle read policy`, () => {
    const d = row({ status: "queued", worker_owner: null });
    const next = transitionDelivery({ delivery: d, receiptStatus }, { type: "claim", lane: "execution" }, at);
    expect(next.effect).toBe(receiptStatus && receiptStatus !== "claimed" ? "delivery" : "reads");
    expect(next.claim_generation).toBe(d.claim_generation + 1);
    expect(next.claim_lane).toBe("execution");
    if (receiptStatus && receiptStatus !== "claimed") {
      expect(
        transitionDelivery({ delivery: { ...d, status: "running" }, receiptStatus }, { type: "finished" }, at)
          .status,
      ).toBe("done");
    }
  });
}

const transitions: {
  name: string;
  state?: Partial<WebhookDelivery>;
  receipt?: "claimed" | "completed";
  event: QueueEvent;
  status: WebhookDelivery["status"];
  phase: WebhookDelivery["retry_phase"];
}[] = [
  {
    name: "due authorization claim",
    state: { status: "pending_ack", acknowledged_at: null, retry_phase: null },
    event: { type: "claim", lane: "ack" },
    status: "running",
    phase: "authorization",
  },
  {
    name: "due execution claim",
    state: { status: "queued" },
    event: { type: "claim", lane: "execution" },
    status: "running",
    phase: "execution",
  },
  {
    name: "authorization acceptance",
    state: { acknowledged_at: null, retry_phase: "authorization" },
    event: { type: "authorized" },
    status: "queued",
    phase: "execution",
  },
  ...(["cancelled", "untrusted", "expired"] as const).map((status) => ({
    name: `silent ${status}`,
    event: { type: "retire" as const, status },
    status,
    phase: "cleanup" as const,
  })),
  {
    name: "duplicate receipt",
    receipt: "claimed",
    event: { type: "duplicate" },
    status: "superseded",
    phase: "execution",
  },
  {
    name: "terminal outcome",
    receipt: "completed",
    event: { type: "finished" },
    status: "done",
    phase: "execution",
  },
  ...(["authorization", "execution", "metadata", "cleanup"] as const).map((phase) => ({
    name: `defer ${phase}`,
    event: { type: "defer" as const, phase },
    status: "deferred" as const,
    phase,
  })),
  {
    name: "unacknowledged poll receipt settlement",
    state: { acknowledged_at: null },
    receipt: "completed",
    event: { type: "settle" },
    status: "deferred",
    phase: "authorization",
  },
  {
    name: "undispatched settlement",
    receipt: "claimed",
    event: { type: "settle" },
    status: "deferred",
    phase: "execution",
  },
  {
    name: "dispatched settlement",
    state: { dispatched_at: at },
    receipt: "claimed",
    event: { type: "settle" },
    status: "deferred",
    phase: "cleanup",
  },
  {
    name: "dispatch",
    receipt: "claimed",
    event: { type: "dispatch" },
    status: "running",
    phase: "execution",
  },
];
for (const t of transitions)
  test(`transition: ${t.name}`, () => {
    const result = transitionDelivery(
      { delivery: row(t.state), receiptStatus: t.receipt, eyesPending: true },
      t.event,
      at,
    );
    expect(result.status).toBe(t.status);
    expect(result.phase).toBe(t.phase);
    if (t.status === "deferred" && t.phase) {
      expect(Date.parse(result.next_attempt_at ?? "")).toBeGreaterThan(Date.parse(at));
      expect(webhookDeferredReason({ ...row(t.state), retry_phase: result.phase })).toBe(
        t.phase === "metadata" ? "pr_metadata_retry" : `${t.phase}_retry`,
      );
    }
  });
for (const lane of ["ack", "execution"] as const)
  test(`legacy ${lane} claim starts its newly assigned phase at attempt one`, () => {
    const result = transitionDelivery(
      {
        delivery: row({
          status: lane === "ack" ? "pending_ack" : "queued",
          acknowledged_at: lane === "ack" ? null : at,
          retry_phase: null,
          attempts: 4,
        }),
      },
      { type: "claim", lane },
      at,
    );
    expect(result).toMatchObject({
      phase: lane === "ack" ? "authorization" : "execution",
      attempts: 1,
      claim_generation: 2,
    });
  });
for (const status of ["cancelled", "untrusted", "expired"] as const)
  for (const phase of ["authorization", "execution", "cleanup"] as const)
    test(`silent ${status} from ${phase} resets only a changed phase counter`, () => {
      const result = transitionDelivery(
        { delivery: row({ retry_phase: phase, attempts: 4 }), eyesPending: true },
        { type: "retire", status },
        at,
      );
      expect(result).toMatchObject({
        status,
        phase: "cleanup",
        attempts: phase === "cleanup" ? 4 : 0,
        claim_generation: 1,
        next_attempt_at: null,
      });
    });
for (const status of ["cancelled", "untrusted", "expired"] as const)
  for (const receiptStatus of ["claimed", "pending", "completed", "refused", "failed"] as const)
    test(`ack receipt ${receiptStatus} supersedes ${status}`, () => {
      const result = transitionDelivery(
        {
          delivery: row({ acknowledged_at: null, retry_phase: "authorization" }),
          receiptStatus,
          eyesPending: true,
        },
        { type: "retire", status },
        at,
      );
      expect(result).toMatchObject({
        status: "superseded",
        phase: "authorization",
        next_attempt_at: null,
        acknowledged_at: null,
        dispatched_at: null,
        claim: "none",
        effect: "none",
      });
      // The exception belongs only to acknowledgement; execution still cannot retire C.
      expect(() =>
        transitionDelivery({ delivery: row(), receiptStatus }, { type: "retire", status }, at),
      ).toThrow("Cannot silently retire");
    });

test("success cleanup policy preserves other effects and fails closed on unknown review facts", () => {
  const confirmed = { phase: "reply-confirmed" as const, replyConfirmed: true };
  expect(effectPolicy(confirmed, "ack-add", at).allowed).toBe(false);
  expect(effectPolicy({ ...confirmed, successfulReview: false }, "ack-add", at).allowed).toBe(true);
  expect(effectPolicy({ ...confirmed, successfulReview: true }, "ack-add", at).allowed).toBe(false);
  expect(effectPolicy(confirmed, "review-success-delete", at).allowed).toBe(false);
  for (const phase of [
    "authorization",
    "execution",
    "dispatched",
    "cleanup",
    "reply-pending",
    "retired",
  ] as const)
    expect(
      effectPolicy({ ...confirmed, phase, successfulReview: true }, "review-success-delete", at).allowed,
    ).toBe(false);
  expect(effectPolicy({ ...confirmed, successfulReview: true }, "review-success-delete", at).allowed).toBe(
    true,
  );
  for (const blocked of [
    { observed: true },
    { stuck: true },
    { completed: true },
    { acknowledged: true },
    { due: "2027-01-01T00:00:00.000Z" },
    { replyConfirmed: false },
  ])
    expect(
      effectPolicy({ ...confirmed, successfulReview: true, ...blocked }, "review-success-delete", at).allowed,
    ).toBe(false);
  expect(effectPolicy({ phase: "retired" }, "eyes-delete", at).allowed).toBe(true);
  expect(effectPolicy({ phase: "retired" }, "review-success-delete", at).allowed).toBe(false);
  expect(
    effectPolicy({ ...confirmed, successfulReview: false, ackAdded: false }, "eyes-delete", at).allowed,
  ).toBe(false);
  expect(effectPolicy({ phase: "cleanup" }, "reply", at).allowed).toBe(false);
  expect(effectPolicy({ phase: "execution" }, "fix-ref", at).allowed).toBe(false);
});

for (const [phase, effects] of Object.entries(EFFECT_RETRY_TABLE))
  for (const [effect, owner] of Object.entries(effects))
    test(`retry cell: ${phase}/${effect}/${owner}`, () => {
      const s = {
        phase: phase as keyof typeof EFFECT_RETRY_TABLE,
        trustedIntent: true,
        replyConfirmed: true,
        ackAdded: true,
      };
      const result = effectPolicy(s, effect as keyof typeof effects, at);
      expect(result.owner).toBe(owner);
      if (owner === "I") expect(result.allowed).toBe(false);
      expect(effectPolicy({ ...s, stuck: true }, effect as keyof typeof effects, at).allowed).toBe(false);
      expect(
        effectPolicy({ ...s, due: "2026-11-01T00:00:00.000Z" }, effect as keyof typeof effects, at).allowed,
      ).toBe(false);
    });
test.each([
  { storedId: "own", actorLogin: undefined, policy: "stored-id" },
  { storedId: "own", actorLogin: "gh-user", policy: "list" },
  { storedId: null, actorLogin: "gh-user", policy: "list" },
  { storedId: null, actorLogin: "revu[bot]", policy: "list" },
  { storedId: null, actorLogin: undefined, policy: "unattributed" },
])("eyes delete authority: %j", ({ storedId, actorLogin, policy }) => {
  expect(eyesCleanupPolicy({ storedId, actorLogin })).toBe(policy);
});

test.each([
  { status: "pending_ack", ack: null, owner: null, allowed: false, dispatch: "release" },
  { status: "running", ack: null, owner: "worker", allowed: false, dispatch: "release" },
  { status: "deferred", ack: null, owner: null, allowed: false, dispatch: "release" },
  { status: "queued", ack: at, owner: null, allowed: true, dispatch: "dispatch" },
  { status: "deferred", ack: at, owner: null, allowed: true, dispatch: "dispatch" },
  { status: "running", ack: at, owner: "worker", allowed: false, dispatch: "release" },
  { status: "superseded", ack: null, owner: null, allowed: true, dispatch: "receipt" },
  ...(["observed", "done", "cancelled", "untrusted", "expired"] as const).map((status) => ({
    status,
    ack: null,
    owner: null,
    allowed: true,
    dispatch: "receipt" as const,
  })),
] as const)("poll lane policy: %j", ({ status, ack, owner, allowed, dispatch }) => {
  const delivery = row({ status, acknowledged_at: ack, worker_owner: owner });
  expect(pollClaimAllowed(delivery, at)).toBe(allowed);
  expect(pollDispatchPolicy(delivery, at)).toBe(dispatch);
});
test("poll-only lane needs no webhook acknowledgement", () => {
  expect(pollClaimAllowed(null, at)).toBe(true);
  expect(pollDispatchPolicy(null, at)).toBe("dispatch");
});
for (const status of ["queued", "deferred"] as const)
  for (const phase of ["authorization", "cleanup"] as const)
    test(`poll yields to ${status} ${phase} rather than admitting an invalid dispatch`, () => {
      const delivery = row({ status, retry_phase: phase, worker_owner: null });
      expect(pollClaimAllowed(delivery, at)).toBe(false);
      expect(pollDispatchPolicy(delivery, at)).toBe("release");
    });

test.each(["runner", "review-post", "prompt-publication"] as const)("dispatch boundary: %s", (effect) => {
  expect(effectPolicy({ phase: "execution" }, effect, at)).toMatchObject({ owner: "X", allowed: true });
  const next = transitionDelivery(
    { delivery: row(), receiptStatus: "claimed" },
    { type: "dispatch", effect },
    at,
  );
  expect(next.dispatched_at).toBe(at);
  expect(next.effect).toBe(effect);
  expect(() =>
    transitionDelivery(
      { delivery: row({ created_at: "2026-10-30T00:00:00.000Z" }), receiptStatus: "claimed" },
      { type: "dispatch", effect },
      at,
    ),
  ).toThrow("Could not start within 24h");
  const settled = transitionDelivery(
    {
      delivery: row({ dispatched_at: next.dispatched_at, command_claim_token: "token" }),
      receiptStatus: "claimed",
      receipt: {
        status: "claimed",
        claim_token: "token",
        execution_lane: "webhook",
        webhook_delivery_id: "d",
        webhook_claim_generation: 1,
      },
    },
    { type: "settle" },
    at,
  );
  expect(settled).toMatchObject({ claim: "fail", phase: "cleanup" });
  expect(effectPolicy({ phase: "cleanup" }, effect, at).allowed).toBe(false);
});

test.each([
  { running: 0, dispatched: 0, blocker: null, committed: 0, winner: "50" },
  { running: 1, dispatched: 0, blocker: null, committed: 0, winner: "123" },
  { running: 1, dispatched: 0, blocker: "100", committed: 0, winner: "123" },
  { running: 0, dispatched: 1, blocker: "100", committed: 0, winner: "123" },
  { running: 1, dispatched: 0, blocker: "100", committed: 1, winner: "50" },
  { running: 0, dispatched: 0, blocker: "50", committed: 0, winner: "50" },
  { running: 1, dispatched: 0, blocker: "50", committed: 0, winner: "50" },
])("spend election: %j", ({ running, dispatched, blocker, committed, winner }) => {
  expect(
    spendWinner([
      { comment_id: "123", created_at: at, running, dispatched, spend_blocked_by: blocker, committed },
      {
        comment_id: "50",
        created_at: "2026-10-30T23:59:00.000Z",
        running: 0,
        dispatched: 0,
        spend_blocked_by: null,
        committed: 0,
      },
    ])?.comment_id,
  ).toBe(winner);
});

test.each([
  ["review", true],
  ["ultrareview", true],
  ["ignore", false],
  ["fix", false],
] as const)("%s spend-candidate policy is %s", (command, candidate) => {
  expect(COMMAND_SPEND_TABLE[command]).toBe(candidate);
  expect(isSpendCandidate(command)).toBe(candidate);
});

test.each([
  ["review", null],
  ["ultrareview", null],
  ["ignore", null],
  ["fix", "prompt-publication"],
] as const)("%s model-free publication policy is %s", (command, effect) => {
  expect(COMMAND_PUBLICATION_TABLE[command]).toBe(effect);
});

test.each([
  "authorization",
  "execution",
  "dispatched",
  "cleanup",
  "reply-pending",
  "reply-confirmed",
  "retired",
] as const)("prompt publication retry owner in %s", (phase) => {
  expect(effectPolicy({ phase }, "prompt-publication", at)).toMatchObject({
    owner: phase === "execution" ? "X" : "I",
    allowed: phase === "execution",
  });
});

test("D and E backoff have independent schedules", () => {
  expect([1, 2, 3, 4, 5].map((n) => retryDelay("D", n))).toEqual([60000, 300000, 900000, 3600000, 3600000]);
  expect([1, 2, 3, 4, 5].map((n) => retryDelay("E", n))).toEqual([30000, 120000, 600000, 1800000, 3600000]);
});

async function fixture(webhook = true) {
  const state = await StateDb.open(":memory:");
  const key = { repo: "o/r", pr: 1, comment_id: "123" };
  if (webhook) state.admitWebhookDelivery(row(), { status: "pending_ack" });
  let now = Date.parse(at);
  setSystemTime(now);
  const remote = new Set<string>();
  let posts = 0;
  const effects: string[] = [];
  const opts = {
    state,
    ref: { repo: key.repo, number: key.pr },
    post: true,
    expectedBotLogin: "revu[bot]",
    now: () => now,
    vcs: {
      listIssueCommentReactions: async (_ref: unknown, _id: string, { content }: { content: string }) =>
        [...remote]
          .filter((id) => (content === "eyes" && id !== "ack") || (content === "+1" && id === "ack"))
          .map((id) => ({ id, user: { login: "revu[bot]" } })),
      addIssueCommentReaction: async (_ref: unknown, _comment: string, content: string) => {
        posts++;
        effects.push(`post:${content}`);
        const id = content === "eyes" ? "eyes" : "ack";
        remote.add(id);
        return { id };
      },
      deleteIssueCommentReaction: async (_ref: unknown, _comment: string, id: string) => {
        effects.push(`delete:${id}`);
        remote.delete(id);
        return "deleted";
      },
    } as unknown as VcsProvider,
  };
  return {
    state,
    key,
    opts,
    remote,
    effects,
    posts: () => posts,
    tick: (ms: number) => {
      now += ms;
      setSystemTime(now);
    },
  };
}
for (const hostTime of ["2026-09-29T00:00:00.000Z", "2026-11-01T00:00:00.000Z"])
  test(`lifecycle fixture shares persistence and retry time from host ${hostTime}`, async () => {
    setSystemTime(new Date(hostTime));
    const f = await fixture();
    try {
      expect(Date.now()).toBe(f.opts.now());
      await addCommandEyes(f.opts, "123", () => true);
      expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.intent_at).toBe(at);
      expect(f.effects).toEqual(["post:eyes"]);
      f.tick(60_000);
      expect(Date.now()).toBe(f.opts.now());
    } finally {
      f.state.close();
    }
  });

for (const effect of Object.keys(
  REACTION_RECONCILIATION_TABLE,
) as (keyof typeof REACTION_RECONCILIATION_TABLE)[])
  for (const capped of [true, false])
    for (const matched of [true, false])
      test(`reconciliation policy ${effect}: capped=${capped} matched=${matched}`, () => {
        const check = () => assertReactionReconciliation(effect, { matched, capped });
        if (capped && (effect === "eyes-delete" || !matched)) expect(check).toThrow("cap");
        else expect(check).not.toThrow();
      });

for (const content of ["eyes", "+1", "confused"] as const)
  test(`reaction adoption CAS ${content} checks match evidence and ownership`, async () => {
    const f = await fixture();
    try {
      const lease = { ...f.key, owner: "adopter", at };
      const reaction = { ...lease, content, reaction_id: "own" };
      expect(f.state.acquireCommandEffects(lease)).toBe(true);
      f.state.recordPrCommandReactionIntent(reaction);
      expect(() =>
        f.state.recordPrCommandReactionAdded({
          ...reaction,
          reconciliation: { matched: false, capped: true },
        }),
      ).toThrow("cap");
      expect(f.state.getPrCommandReaction(reaction)?.added_at).toBeNull();
      f.state.releaseCommandEffects(lease);
      expect(() =>
        f.state.recordPrCommandReactionAdded({
          ...reaction,
          reconciliation: { matched: true, capped: true },
        }),
      ).toThrow("ownership");
      expect(f.state.acquireCommandEffects(lease)).toBe(true);
      f.state.recordPrCommandReactionAdded({
        ...reaction,
        reconciliation: { matched: true, capped: true },
      });
      expect(f.state.getPrCommandReaction(reaction)).toMatchObject({ reaction_id: "own", added_at: at });
      if (content === "eyes") {
        expect(() =>
          f.state.recordPrCommandReactionRemoved({
            ...reaction,
            cleanup: {
              unresolvedBefore: false,
              listed: true,
              deletedIds: ["own"],
              reconciliation: { matched: true, capped: true },
            },
          }),
        ).toThrow("cap");
        expect(f.state.getPrCommandReaction(reaction)?.removed_at).toBeNull();
      }
    } finally {
      f.state.close();
    }
  });

for (const content of ["eyes", "+1", "confused"] as const)
  for (const matched of [true, false])
    test(`capped ${content} add listing with trusted match=${matched}`, async () => {
      const f = await fixture(content === "eyes");
      let listing: ReturnType<typeof spyOn> | undefined;
      let fault: ReturnType<typeof spyOn> | undefined;
      try {
        if (content !== "eyes") {
          // A terminal poll receipt avoids introducing webhook execution into delivery recovery.
          f.state.claimPrCommand({
            ...f.key,
            command: "ignore",
            actor: "owner",
            target_head: "a".repeat(40),
            body_digest: "b".repeat(64),
            created_at: at,
            claim_token: "receipt",
          });
          f.state.finishPrCommand({
            ...f.key,
            claim_token: "receipt",
            status: content === "+1" ? "completed" : "refused",
            reply: "Terminal result",
          });
          f.state.markPrCommandReplyPosted(f.key);
        }
        const run = () =>
          content === "eyes"
            ? addCommandEyes(f.opts, "123", () => true)
            : completeCommandReactions(f.opts, "123", () => true);
        // The remote POST commits but the local completion write crashes.
        fault = spyOn(f.state, "recordPrCommandReactionAdded").mockImplementationOnce(() => {
          throw new Error("crash after reaction POST");
        });
        await expect(run()).rejects.toThrow("crash after reaction POST");
        expect(fault).toHaveBeenCalledTimes(1);
        expect(f.effects).toEqual([`post:${content}`]);
        fault.mockRestore();
        const id = content === "eyes" ? "eyes" : "ack";
        expect(f.remote.has(id)).toBe(true);
        const page = Array.from({ length: 100 }, (_, i) => ({
          id: `human-${i}`,
          user: { login: `human-${i}` },
        }));
        if (matched) page[99] = { id, user: { login: "ReVu[BoT]" } };
        listing = spyOn(f.opts.vcs, "listIssueCommentReactions").mockResolvedValue(page);
        f.tick(60_000);
        await run();
        expect(listing).toHaveBeenCalledWith(f.opts.ref, "123", { content });
        const reaction = f.state.getPrCommandReaction({ ...f.key, content });
        expect(!!reaction?.added_at).toBe(matched);
        expect(reaction?.reaction_id).toBe(matched ? id : null);
        expect(f.effects).toEqual([`post:${content}`]);
        if (content !== "eyes") expect(!!f.state.getPrCommand(f.key)?.acked_at).toBe(matched);
        if (!matched) {
          expect(reaction?.last_error).toContain("cap");
          expect(
            f.state.getCommandEffect({ ...f.key, effect: content === "eyes" ? "eyes-add" : "ack-add" })
              ?.next_at,
          ).toBeTruthy();
        }
      } finally {
        fault?.mockRestore();
        listing?.mockRestore();
        f.state.close();
      }
    });

for (const matched of [true, false])
  test(`capped eyes delete listing with trusted match=${matched} cannot confirm cleanup`, async () => {
    const f = await fixture();
    let listing: ReturnType<typeof spyOn> | undefined;
    try {
      await addCommandEyes(f.opts, "123", () => true);
      f.state.cancelQueuedWebhookDeliveries({ ...f.key, now: at });
      const page = Array.from({ length: 100 }, (_, i) => ({
        id: `human-${i}`,
        user: { login: `human-${i}` },
      }));
      if (matched) page[99] = { id: "eyes", user: { login: "revu[bot]" } };
      listing = spyOn(f.opts.vcs, "listIssueCommentReactions").mockResolvedValue(page);
      expect(await removeCommandEyes(f.opts, "123", () => true)).toBe(false);
      expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.removed_at).toBeNull();
      expect(f.effects).toEqual(["post:eyes", "delete:eyes"]);
      expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })).toMatchObject({
        deleted_reaction_id: "eyes",
        removed_at: null,
      });
      expect(f.state.getCommandEffect({ ...f.key, effect: "eyes-delete" })?.next_at).toBeTruthy();
    } finally {
      listing?.mockRestore();
      f.state.close();
    }
  });

for (const content of ["eyes", "+1", "confused"] as const)
  for (const stored of [true, false])
    for (const actor of [true, false])
      test(`stored deletion policy ${content}: stored=${stored} actor=${actor}`, async () => {
        const f = await fixture();
        try {
          expect(
            reactionDeletionPolicy({
              storedId: stored ? "own" : null,
              actorLogin: actor ? "revu[bot]" : undefined,
            }),
          ).toEqual({ deleteStored: stored, requiresCompleteListing: actor || !stored });
          const lease = { ...f.key, owner: "delete-owner", at };
          const reaction = { ...lease, content, reaction_id: "own" };
          expect(f.state.acquireCommandEffects(lease)).toBe(true);
          f.state.recordPrCommandReactionIntent(reaction);
          f.state.recordPrCommandReactionAdded(reaction);
          expect(() => f.state.recordPrCommandReactionDeleted({ ...reaction, reaction_id: "other" })).toThrow(
            "Reaction deletion persistence rejected; reread identity/ownership and retry",
          );
          f.state.releaseCommandEffects(lease);
          expect(() => f.state.recordPrCommandReactionDeleted(reaction)).toThrow("ownership");
          expect(f.state.acquireCommandEffects(lease)).toBe(true);
          f.state.recordPrCommandReactionDeleted(reaction);
          expect(f.state.getPrCommandReaction(reaction)).toMatchObject({
            deleted_reaction_id: "own",
            removed_at: null,
          });
        } finally {
          f.state.close();
        }
      });

for (const stored of [true, false])
  for (const discovery of ["capped", "failed"] as const)
    for (const result of ["deleted", "missing"] as const)
      test(`eyes cleanup stored=${stored}, discovery=${discovery}, DELETE=${result}`, async () => {
        const f = await fixture();
        try {
          if (stored) await addCommandEyes(f.opts, "123", () => true);
          else f.state.recordPrCommandReactionIntent({ ...f.key, content: "eyes" });
          f.state.cancelQueuedWebhookDeliveries({ ...f.key, now: at });
          f.opts.vcs.listIssueCommentReactions = async () => {
            if (discovery === "failed") throw new Error("listing outage");
            return Array.from({ length: 100 }, (_, i) => ({
              id: `human-${i}`,
              user: { login: `human-${i}` },
            }));
          };
          f.opts.vcs.deleteIssueCommentReaction = async (_ref, _comment, id) => {
            f.effects.push(`delete:${id}`);
            f.remote.delete(id);
            return result;
          };
          expect(await removeCommandEyes(f.opts, "123", () => true)).toBe(false);
          expect(f.effects).toEqual(stored ? ["post:eyes", "delete:eyes"] : []);
          const reaction = f.state.getPrCommandReaction({ ...f.key, content: "eyes" });
          expect(reaction?.removed_at).toBeNull();
          expect(reaction).toMatchObject({ deleted_reaction_id: stored ? "eyes" : null });
          expect(reaction?.last_error).toContain(discovery === "capped" ? "cap" : "listing outage");
          expect(f.state.getCommandEffect({ ...f.key, effect: "eyes-delete" })?.next_at).toBeTruthy();
          // A later complete listing confirms absence without a new POST.
          f.opts.vcs.listIssueCommentReactions = async () => [];
          f.tick(60_000);
          expect(await removeCommandEyes(f.opts, "123", () => true)).toBe(true);
          expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.removed_at).toBeTruthy();
        } finally {
          f.state.close();
        }
      });

for (const lane of ["silent", "terminal"] as const)
  for (const interruption of ["transient-delete", "crash-before-delete", "crash-after-delete"] as const)
    for (const discovery of ["capped", "failed"] as const)
      test(`${lane} cleanup retains original DELETE authority after ${interruption} and ${discovery} takeover`, async () => {
        const f = await fixture(lane === "silent");
        let fault: ReturnType<typeof spyOn> | undefined;
        try {
          await addCommandEyes(f.opts, "123", () => true);
          if (lane === "silent") {
            f.state.cancelQueuedWebhookDeliveries({ ...f.key, now: at });
          } else {
            f.state.claimPrCommand({
              ...f.key,
              command: "ignore",
              actor: "owner",
              target_head: "a".repeat(40),
              body_digest: "b".repeat(64),
              created_at: at,
              claim_token: "cleanup-claim",
            });
            f.state.finishPrCommand({
              ...f.key,
              claim_token: "cleanup-claim",
              status: "completed",
              reply: "Result",
            });
            f.state.markPrCommandReplyPosted(f.key);
            f.state.recordPrCommandReactionIntent({ ...f.key, content: "+1" });
            f.state.recordPrCommandReactionAdded({ ...f.key, content: "+1", reaction_id: "ack" });
          }
          const run = async () => {
            if (lane === "silent") await removeCommandEyes(f.opts, "123", () => true);
            else await completeCommandReactions(f.opts, "123", () => true);
          };
          f.remote.add("other-eyes");
          const list = f.opts.vcs.listIssueCommentReactions;
          if (!list) throw new Error("Fixture requires reaction listing");
          f.opts.vcs.listIssueCommentReactions = async () =>
            ["other-eyes", "eyes"].map((id) => ({ id, user: { login: "revu[bot]" } }));
          f.opts.vcs.deleteIssueCommentReaction = async (_ref, _comment, id) => {
            f.effects.push(`delete:${id}`);
            return f.remote.delete(id) ? "deleted" : "missing";
          };
          if (interruption === "transient-delete") {
            fault = spyOn(f.opts.vcs, "deleteIssueCommentReaction").mockRejectedValueOnce(
              new Error("HTTP 503"),
            );
          } else if (interruption === "crash-before-delete") {
            const persist = f.state.recordPrCommandReactionIdentity.bind(f.state);
            fault = spyOn(f.state, "recordPrCommandReactionIdentity").mockImplementationOnce((input) => {
              persist(input);
              throw new Error("crash after identity persistence");
            });
          } else {
            fault = spyOn(f.state, "recordPrCommandReactionDeleted").mockImplementationOnce(() => {
              throw new Error("crash after DELETE before persistence");
            });
          }
          await run();
          expect(fault).toHaveBeenCalledTimes(1);
          expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })).toMatchObject({
            reaction_id: "eyes",
            deleted_reaction_id: null,
            removed_at: null,
          });
          fault.mockRestore();
          f.opts.vcs.listIssueCommentReactions = async () => {
            if (discovery === "failed") throw new Error("listing outage");
            return Array.from({ length: 100 }, (_, i) => ({ id: `human-${i}`, user: { login: "human" } }));
          };
          f.tick(60_000);
          await run();
          expect(f.remote.has("eyes")).toBe(false);
          expect(f.remote.has("other-eyes")).toBe(true);
          expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })).toMatchObject({
            reaction_id: "eyes",
            deleted_reaction_id: "eyes",
            removed_at: null,
          });
          expect(f.state.getCommandEffect({ ...f.key, effect: "eyes-delete" })?.next_at).toBeTruthy();
          if (lane === "terminal") expect(f.state.getPrCommand(f.key)?.acked_at).toBeNull();
          // Restored discovery deletes the remaining own reaction without replaying execution or POST.
          f.opts.vcs.listIssueCommentReactions = list;
          f.tick(300_000);
          await run();
          expect(f.remote.size).toBe(0);
          expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.removed_at).toBeTruthy();
          expect(f.posts()).toBe(1);
          if (lane === "terminal") expect(f.state.getPrCommand(f.key)?.acked_at).toBeTruthy();
        } finally {
          fault?.mockRestore();
          f.state.close();
        }
      });

test("settled stored-id cleanup needs no discovery when actor is unavailable", async () => {
  const f = await fixture();
  try {
    await addCommandEyes(f.opts, "123", () => true);
    f.state.cancelQueuedWebhookDeliveries({ ...f.key, now: at });
    const { expectedBotLogin: _actor, ...opts } = f.opts;
    opts.vcs.listIssueCommentReactions = async () => {
      throw new Error("must not list");
    };
    expect(await removeCommandEyes(opts, "123", () => true)).toBe(true);
    expect(f.effects).toEqual(["post:eyes", "delete:eyes"]);
    expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })).toMatchObject({
      deleted_reaction_id: "eyes",
      removed_at: at,
    });
  } finally {
    f.state.close();
  }
});

for (const status of ["completed", "refused"] as const)
  for (const discovery of ["capped", "failed"] as const)
    test(`terminal ${status} deletes stored eyes despite ${discovery} discovery, not acked`, async () => {
      const f = await fixture(false);
      try {
        await addCommandEyes(f.opts, "123", () => true);
        f.state.claimPrCommand({
          ...f.key,
          command: "ignore",
          actor: "owner",
          target_head: "a".repeat(40),
          body_digest: "b".repeat(64),
          created_at: at,
          claim_token: "terminal",
        });
        f.state.finishPrCommand({ ...f.key, claim_token: "terminal", status, reply: "Result" });
        f.state.markPrCommandReplyPosted(f.key);
        const content = status === "completed" ? "+1" : "confused";
        f.state.recordPrCommandReactionIntent({ ...f.key, content });
        f.state.recordPrCommandReactionAdded({ ...f.key, content, reaction_id: "ack" });
        f.opts.vcs.listIssueCommentReactions = async () => {
          if (discovery === "failed") throw new Error("listing outage");
          return Array.from({ length: 100 }, (_, i) => ({ id: `human-${i}`, user: { login: "human" } }));
        };
        await completeCommandReactions(f.opts, "123", () => true);
        expect(f.effects).toEqual(["post:eyes", "delete:eyes"]);
        expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })).toMatchObject({
          deleted_reaction_id: "eyes",
          removed_at: null,
        });
        expect(f.state.getPrCommand(f.key)?.acked_at).toBeNull();
      } finally {
        f.state.close();
      }
    });

for (const crash of ["before-post", "after-post"] as const)
  test(`eyes ambiguous crash ${crash} retains intent without duplicate POST or false cleanup`, async () => {
    const f = await fixture();
    const begin = f.state.beginEyesAttempt.bind(f.state);
    const fault =
      crash === "before-post"
        ? spyOn(f.state, "beginEyesAttempt").mockImplementationOnce((input) => {
            // This simulates a crash immediately after the potentially remote intent commits.
            const id = begin(input);
            throw new Error(`crash ${id}`);
          })
        : spyOn(f.state, "settleEyesAttempt").mockImplementationOnce(() => {
            throw new Error("crash after POST");
          });
    try {
      await expect(addCommandEyes(f.opts, "123", () => true)).rejects.toThrow("crash");
      expect(fault).toHaveBeenCalledTimes(1);
      expect(f.state.hasUnresolvedEyes(f.key)).toBe(true);
      expect(f.effects).toEqual(crash === "after-post" ? ["post:eyes"] : []);
      expect(f.remote.has("eyes")).toBe(crash === "after-post");
      const count = f.posts();
      fault.mockRestore();
      f.tick(60000);
      await addCommandEyes(f.opts, "123", () => true);
      expect(f.posts()).toBe(count);
      f.state.cancelQueuedWebhookDeliveries({ ...f.key, now: new Date(f.opts.now()).toISOString() });
      await removeCommandEyes(f.opts, "123", () => true);
      expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.removed_at).toBeNull();
      f.remote.add("late-eyes");
      f.tick(60000);
      await removeCommandEyes(f.opts, "123", () => true);
      expect(f.remote.size).toBe(0);
      expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.removed_at).toBeNull();
      f.tick(24 * 3600000);
      await removeCommandEyes(f.opts, "123", () => true);
      expect(f.state.listStuckCommandEffects().length).toBeGreaterThan(0);
      expect(f.state.pruneWebhookDeliveries("2027-01-01T00:00:00.000Z")).toBe(0);
    } finally {
      fault.mockRestore();
      f.state.close();
    }
  });
test("eyes removal CAS rejects missing authority, unresolved POSTs and displaced owners", async () => {
  const f = await fixture();
  try {
    const lease = { ...f.key, owner: "cleanup-owner", at };
    const reaction = { ...lease, content: "eyes" as const };
    expect(f.state.acquireCommandEffects(lease)).toBe(true);
    f.state.recordPrCommandReactionIntent(reaction);
    f.state.recordPrCommandReactionAdded({ ...reaction, reaction_id: "own" });
    expect(() => f.state.recordPrCommandReactionRemoved(reaction)).toThrow(
      "Eyes POST settlement must precede absence/deletion confirmation",
    );
    const cleanup = { unresolvedBefore: false, listed: false, deletedIds: ["own"] };
    const attempt = f.state.beginEyesAttempt(lease);
    expect(() => f.state.recordPrCommandReactionRemoved({ ...reaction, cleanup })).toThrow(
      "Eyes POST settlement must precede absence/deletion confirmation",
    );
    f.state.settleEyesAttempt({ id: attempt, at, outcome: "success" });
    f.state.releaseCommandEffects(lease);
    expect(() => f.state.recordPrCommandReactionRemoved({ ...reaction, cleanup })).toThrow(
      "Reaction persistence ownership rejected",
    );
    expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.removed_at).toBeNull();
    expect(f.state.acquireCommandEffects(lease)).toBe(true);
    expect(() =>
      f.state.recordPrCommandReactionRemoved({
        ...reaction,
        cleanup: { ...cleanup, listingRequired: true },
      }),
    ).toThrow("discovery");
    f.state.recordPrCommandReactionRemoved({ ...reaction, cleanup });
    expect(f.state.getPrCommandReaction(reaction)?.removed_at).toBeTruthy();
  } finally {
    f.state.close();
  }
});

test("failed eyes add is maintenance-discoverable while execution is deferred without receipt", async () => {
  const f = await fixture();
  f.opts.vcs.addIssueCommentReaction = async () => {
    throw Object.assign(new Error("rate limited"), { status: 429 });
  };
  try {
    await addCommandEyes(f.opts, "123", () => true);
    expect(f.state.getPrCommand(f.key)).toBeNull();
    expect(f.state.listCommandEyesWork(at)).toEqual([]);
    f.tick(60000);
    expect(f.state.listCommandEyesWork(new Date(f.opts.now()).toISOString())).toEqual([f.key]);
    f.opts.vcs.addIssueCommentReaction = async () => ({ id: "retry-eyes" });
    await addCommandEyes(f.opts, "123", () => true);
    expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.added_at).toBeTruthy();
  } finally {
    f.state.close();
  }
});

for (const effect of ["ack-add", "eyes-delete"] as const)
  for (const point of ["before", "after"] as const)
    test(`crash ${point} ${effect} keeps durable recovery without execution`, async () => {
      const f = await fixture();
      let fault: ReturnType<typeof spyOn> | undefined;
      try {
        await addCommandEyes(f.opts, "123", () => true);
        f.state.acquireServiceLease({ name: "webhook-worker", owner: "owner", now: at });
        expect(
          f.state.claimWebhookDelivery({ delivery_id: "d", owner: "owner", lane: "ack", now: at }),
        ).not.toBeNull();
        f.state.transitionWebhookDelivery({
          ...webhookClaimFence(f.state.getWebhookDelivery("d")),
          delivery_id: "d",
          owner: "owner",
          status: "queued",
          now: at,
        });
        f.state.claimPrCommand({
          ...f.key,
          command: "fix",
          actor: "owner",
          target_head: "a".repeat(40),
          body_digest: "b".repeat(64),
          created_at: at,
          claim_token: "claim",
        });
        f.state.finishPrCommand({
          ...f.key,
          claim_token: f.state.getPrCommand(f.key)?.claim_token ?? "missing",
          status: "completed",
          reply: "Completed",
        });
        f.state.markPrCommandReplyPosted(f.key);
        if (effect === "eyes-delete") {
          f.state.recordPrCommandReactionIntent({ ...f.key, content: "+1" });
          f.state.recordPrCommandReactionAdded({ ...f.key, content: "+1", reaction_id: "ack" });
          f.remote.add("ack");
        }
        if (point === "before") {
          const prepare = f.state.prepareCommandEffect.bind(f.state);
          fault = spyOn(f.state, "prepareCommandEffect").mockImplementationOnce((input) => {
            const result = prepare(input);
            throw new Error(`crash before ${effect}: ${result}`);
          });
        } else if (effect === "ack-add") {
          fault = spyOn(f.state, "recordPrCommandReactionAdded").mockImplementationOnce(() => {
            throw new Error("crash after ack");
          });
        } else {
          fault = spyOn(f.state, "recordPrCommandReactionRemoved").mockImplementationOnce(() => {
            throw new Error("crash after delete");
          });
        }
        try {
          await completeCommandReactions(f.opts, "123", () => true);
        } catch {
          /* process crash */
        }
        expect(fault).toHaveBeenCalledTimes(1);
        expect(f.effects).toEqual([
          "post:eyes",
          ...(effect === "ack-add" && point === "after" ? ["post:+1"] : []),
          ...(effect === "eyes-delete" && point === "after" ? ["delete:eyes"] : []),
        ]);
        expect(f.remote.has("ack")).toBe(effect === "eyes-delete" || point === "after");
        expect(f.remote.has("eyes")).toBe(effect !== "eyes-delete" || point === "before");
        fault.mockRestore();
        expect(f.state.getPrCommand(f.key)?.acked_at).toBeNull();
        expect(f.state.getCommandEffect({ ...f.key, effect })?.next_at).toBeTruthy();
        f.tick(60000);
        await completeCommandReactions(f.opts, "123", () => true);
        expect(f.state.getPrCommand(f.key)?.acked_at).toBeTruthy();
        expect(f.state.getPrCommandReaction({ ...f.key, content: "eyes" })?.removed_at).toBeTruthy();
        expect(f.effects.filter((effect) => effect === "post:+1")).toHaveLength(effect === "ack-add" ? 1 : 0);
        expect(f.remote.has("eyes")).toBe(false);
        const settledEffects = [...f.effects];
        await completeCommandReactions(f.opts, "123", () => true);
        expect(f.effects).toEqual(settledEffects);
      } finally {
        fault?.mockRestore();
        f.state.close();
      }
    });

for (const started of [null, "2026-10-30T00:00:00.000Z", "2026-11-01T00:00:00.000Z"]) {
  test(`receipt delivery start preserves its fixed lifecycle window (${started})`, () => {
    expect(receiptDeliveryStart(started, at)).toBe(started ?? at);
  });
}

for (const event of ["reply-attempt", "reply-confirmed", "acknowledged", "retry"] as const)
  test(`receipt transition ${event} validates terminal evidence`, () => {
    const receipt = {
      status: "completed" as const,
      reply: "Completed",
      reply_posted_at: event === "reply-attempt" ? null : at,
    };
    expect(receiptTransition(receipt, event, { ackAdded: true, eyesRemoved: true }).persist).toBe(event);
    expect(() => receiptTransition({ status: "claimed" }, event)).toThrow(
      "Terminal delivery requires an unclaimed outcome",
    );
    if (event === "acknowledged") {
      expect(() =>
        receiptTransition(receipt, event, { ackAdded: true, eyesRemoved: true, unresolvedEyes: true }),
      ).toThrow("Acknowledgement requires confirmed reply, ack and settled eyes cleanup");
      expect(() => receiptTransition({ ...receipt, reply_posted_at: null }, event)).toThrow(
        "Acknowledgement requires confirmed reply, ack and settled eyes cleanup",
      );
    }
  });
