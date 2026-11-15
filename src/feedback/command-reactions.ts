import { randomUUID } from "node:crypto";
import type { PrCommandKey } from "../state/db.ts";
import { type PrRef, VcsWriteNotDispatched } from "../vcs/provider.ts";
import {
  type Effect,
  EffectDispatchRejectedError,
  assertReactionReconciliation,
  compositePhase,
  effectPolicy,
  effectWrite,
  effectWriteFence,
  eyesCleanupPolicy,
  leaseOwnership,
  participatingWebhook,
  reactionDeletionIds,
  reactionDeletionPolicy,
  successfulReview,
} from "../webhook/lifecycle.ts";
import type { CommandExecutorOptions } from "./command-executor.ts";

type ReactionOptions = Pick<
  CommandExecutorOptions,
  "post" | "dryRun" | "state" | "vcs" | "expectedBotLogin" | "replyAuthorLogin" | "now"
> & { ref: PrRef };
const timestamp = (opts: ReactionOptions) => new Date((opts.now ?? Date.now)()).toISOString();
const keyFor = (opts: ReactionOptions, commentId: string) => ({
  repo: opts.ref.repo,
  pr: opts.ref.number,
  comment_id: commentId,
});

/** One local effect lease spans G/L/S handoff; it never fences a submitted remote request. */
async function owned<T>(
  opts: ReactionOptions,
  commentId: string,
  owns: () => boolean,
  work: (owner: string, current: () => boolean) => Promise<T>,
): Promise<T | undefined> {
  if (!opts.post || opts.dryRun || !owns()) return;
  const lease = { ...keyFor(opts, commentId), owner: randomUUID() };
  if (!opts.state.acquireCommandEffects({ ...lease, at: timestamp(opts) })) return;
  const current = leaseOwnership(
    () => owns() && opts.state.renewCommandEffects({ ...lease, at: timestamp(opts) }),
  );
  const heartbeat = setInterval(current, 60_000);
  heartbeat.unref?.();
  try {
    return await work(lease.owner, current);
  } finally {
    clearInterval(heartbeat);
    opts.state.releaseCommandEffects(lease);
  }
}

function policyFor(opts: ReactionOptions, key: PrCommandKey, effect: Effect, inFlight = false) {
  const c = opts.state.getPrCommand(key);
  const w = participatingWebhook(opts.state.getCommandWebhook(key), c);
  const r = opts.state.getPrCommandReaction({ ...key, content: "eyes" });
  const e = opts.state.getCommandEffect({ ...key, effect });
  const ack =
    c && opts.state.getPrCommandReaction({ ...key, content: c.status === "completed" ? "+1" : "confused" });
  const policy = effectPolicy(
    {
      phase: compositePhase(w, c),
      observed: w?.status === "observed",
      trustedIntent: !!r,
      replyConfirmed: !!c?.reply_posted_at,
      ackAdded: !!ack?.added_at,
      successfulReview: successfulReview(c),
      stuck:
        (w?.retirement_reason !== "unconfigured" &&
          c?.retirement_reason !== "unconfigured" &&
          !!c?.stuck_at) ||
        !!e?.stuck_at ||
        ((effect === "review-success-delete" || effect === "eyes-delete") &&
          !!c &&
          (c.status === "claimed" || !!c.claim_token)),
      acknowledged:
        w?.retirement_reason !== "unconfigured" &&
        c?.retirement_reason !== "unconfigured" &&
        !!c?.acked_at &&
        !(successfulReview(c) && (effect === "review-success-delete" || effect === "eyes-delete")),
      completed:
        effect === "eyes-add"
          ? !!r?.added_at || !!r?.removed_at
          : effect === "eyes-delete"
            ? !!r?.removed_at
            : effect === "review-success-delete"
              ? !!ack?.removed_at
              : !!ack?.added_at,
      // Unresolved requests may be reconciled, never posted again.
      due: inFlight ? null : (e?.next_at ?? null),
    },
    effect,
    timestamp(opts),
  );
  return policy;
}

function prepare(opts: ReactionOptions, key: PrCommandKey, effect: Effect, owner: string): boolean {
  return (
    policyFor(opts, key, effect).allowed &&
    opts.state.prepareCommandEffect({ ...key, effect, owner, at: timestamp(opts) })
  );
}

function httpStatus(error: unknown): number | undefined {
  const status = error && typeof error === "object" && "status" in error ? error.status : undefined;
  if (typeof status === "number") return status;
  // gh preserves explicit HTTP diagnostics, not a numeric status property.
  const diagnostic = /\bHTTP\s+(\d{3})\b/i.exec(String(error));
  return diagnostic ? Number(diagnostic[1]) : undefined;
}
function definitiveNoWrite(error: unknown): boolean {
  return [400, 401, 403, 404, 410, 422, 429].includes(httpStatus(error) ?? 0);
}
function permanent(error: unknown): boolean {
  return (
    !(error instanceof VcsWriteNotDispatched) && [401, 403, 404, 410, 422].includes(httpStatus(error) ?? 0)
  );
}
function failed(
  opts: ReactionOptions,
  key: PrCommandKey,
  effect: Effect,
  content: "eyes" | "+1" | "confused",
  error: unknown,
  owner: string,
) {
  const message = `${String(error)}. Check App Issues:write access and retry delivery; unresolved eyes requests require reconciliation.`;
  opts.state.recordPrCommandReactionError({ ...key, owner, content, error: message });
  opts.state.failCommandEffect({
    ...key,
    owner,
    effect,
    at: timestamp(opts),
    error: message,
    stuck: permanent(error),
  });
}
async function ownReactions(
  opts: ReactionOptions,
  commentId: string,
  content: "eyes" | "+1" | "confused",
  effect: "eyes-add" | "ack-add" | "eyes-delete",
) {
  const author = opts.expectedBotLogin ?? opts.replyAuthorLogin;
  if (!author || !opts.vcs.listIssueCommentReactions)
    throw new Error("Reaction reconciliation needs trusted bot and listing support");
  const all = await opts.vcs.listIssueCommentReactions(opts.ref, commentId, { content });
  const found = all.filter((r) => r.user.login.toLowerCase() === author.toLowerCase());
  const reconciliation = { matched: found.length > 0, capped: all.length >= 100 };
  assertReactionReconciliation(effect, reconciliation);
  return { found, reconciliation };
}

/** Intent and each possibly-remote eyes attempt survive timeout, crash and ownership handoff. */
export async function addCommandEyes(
  opts: ReactionOptions,
  commentId: string,
  owns: () => boolean,
): Promise<void> {
  await owned(opts, commentId, owns, async (owner, current) => {
    const key = keyFor(opts, commentId);
    const c = opts.state.getPrCommand(key);
    const w = participatingWebhook(opts.state.getCommandWebhook(key), c);
    if (
      c?.reply_posted_at ||
      c?.stuck_at ||
      (w && ["cancelled", "untrusted", "expired", "observed"].includes(w.status))
    )
      return;
    const reactionKey = { ...key, owner, content: "eyes" as const };
    opts.state.recordPrCommandReactionIntent(reactionKey);
    if (!prepare(opts, key, "eyes-add", owner)) return;
    const attempts = opts.state.getCommandEffect({ ...key, effect: "eyes-add" })?.attempts;
    let listing: Awaited<ReturnType<typeof ownReactions>>;
    try {
      listing = await ownReactions(opts, commentId, "eyes", "eyes-add");
    } catch (error) {
      if (current()) failed(opts, key, "eyes-add", "eyes", error, owner);
      return;
    }
    if (!current()) return;
    if (listing.found[0]) {
      opts.state.recordPrCommandReactionAdded({
        ...reactionKey,
        reaction_id: listing.found[0].id,
        reconciliation: listing.reconciliation,
      });
      return;
    }
    if (opts.state.hasUnresolvedEyes(key)) {
      failed(
        opts,
        key,
        "eyes-add",
        "eyes",
        new Error("Prior eyes POST may still commit; reconcile without another POST"),
        owner,
      );
      return;
    }
    // Execution can finish while listing is in flight. Effect ownership is not an
    // execution lock: recheck the composite reply/retirement gate before sending.
    const freshReceipt = opts.state.getPrCommand(key);
    const freshWebhook = participatingWebhook(opts.state.getCommandWebhook(key), freshReceipt);
    if (
      freshReceipt?.reply_posted_at ||
      freshReceipt?.stuck_at ||
      (freshWebhook && ["cancelled", "untrusted", "expired", "observed"].includes(freshWebhook.status))
    )
      return;
    const attempt = opts.state.beginEyesAttempt({
      ...key,
      owner,
      at: timestamp(opts),
      ...(attempts === undefined ? {} : { attempts }),
    });
    let reaction: Awaited<ReturnType<NonNullable<CommandExecutorOptions["vcs"]["addIssueCommentReaction"]>>>;
    try {
      if (!opts.vcs.addIssueCommentReaction)
        throw Object.assign(new Error("Reaction posting unavailable"), { status: 422 });
      const dispatch = {
        ...key,
        kind: "eyes-add" as const,
        owner,
        identity: { attempts: attempts ?? 1, eyesAttempt: attempt },
      };
      const add = opts.vcs.addIssueCommentReaction.bind(opts.vcs);
      reaction = await effectWrite(
        () =>
          add(opts.ref, commentId, "eyes", {
            beforeWrite: effectWriteFence(current, () =>
              opts.state.prepareEffectDispatch({ ...dispatch, owns: current, at: timestamp(opts) }),
            ),
          }),
        () => opts.state.settleEffectNotDispatched({ ...dispatch, at: timestamp(opts) }),
      );
      // A resolved provider call is definitive even when its optional ID is absent.
    } catch (error) {
      if (error instanceof EffectDispatchRejectedError) return;
      if (!(error instanceof VcsWriteNotDispatched) && definitiveNoWrite(error))
        opts.state.settleEyesAttempt({ id: attempt, at: timestamp(opts), outcome: "no-write" });
      if (current()) failed(opts, key, "eyes-add", "eyes", error, owner);
      return;
    }
    opts.state.settleEyesAttempt({ id: attempt, at: timestamp(opts), outcome: "success" });
    if (current())
      opts.state.recordPrCommandReactionAdded({
        ...reactionKey,
        ...(reaction ? { reaction_id: reaction.id } : {}),
      });
  });
}

/** A terminal reply gates ack; a confirmed ack gates deletion. */
export async function completeCommandReactions(
  opts: ReactionOptions,
  commentId: string,
  owns: () => boolean,
): Promise<void> {
  await owned(opts, commentId, owns, async (owner, current) => {
    const key = keyFor(opts, commentId);
    const receipt = opts.state.getPrCommand(key);
    if (!receipt?.reply_posted_at || receipt.status === "claimed" || receipt.claim_token || receipt.stuck_at)
      return;
    if (successfulReview(receipt)) {
      opts.state.recordPrCommandReactionIntent({ ...key, owner, content: "+1" });
      const successRemoved = await removeOwned(opts, commentId, owner, current, "+1");
      const eyesRemoved = await removeOwned(opts, commentId, owner, current);
      if (successRemoved && eyesRemoved && current()) opts.state.markPrCommandAcked({ ...key, owner });
      return;
    }
    const content = receipt.status === "completed" ? ("+1" as const) : ("confused" as const);
    const ack = { ...key, owner, content };
    opts.state.recordPrCommandReactionIntent(ack);
    if (!opts.state.getPrCommandReaction(ack)?.added_at) {
      if (!prepare(opts, key, "ack-add", owner)) return;
      const attempts = opts.state.getCommandEffect({ ...key, effect: "ack-add" })?.attempts;
      let reaction: Awaited<
        ReturnType<NonNullable<CommandExecutorOptions["vcs"]["addIssueCommentReaction"]>>
      >;
      let reconciliation: Awaited<ReturnType<typeof ownReactions>>["reconciliation"] | undefined;
      try {
        const listing = await ownReactions(opts, commentId, content, "ack-add");
        const { found } = listing;
        if (found[0]) reconciliation = listing.reconciliation;
        if (!current()) return;
        if (!opts.vcs.addIssueCommentReaction && !found[0])
          throw Object.assign(new Error("Reaction posting unavailable"), { status: 422 });
        if (
          !found[0] &&
          attempts !== undefined &&
          !opts.state.refreshCommandEffect({
            ...key,
            effect: "ack-add",
            owner,
            attempts,
            at: timestamp(opts),
          })
        )
          return;
        reaction =
          found[0] ??
          (await effectWrite(
            () =>
              opts.vcs.addIssueCommentReaction?.(opts.ref, commentId, content, {
                beforeWrite: effectWriteFence(current, () =>
                  opts.state.prepareEffectDispatch({
                    ...key,
                    kind: "ack-add",
                    owner,
                    owns: current,
                    at: timestamp(opts),
                    identity: { attempts: attempts ?? 1 },
                  }),
                ),
              }) ?? Promise.resolve(undefined),
            () =>
              opts.state.settleEffectNotDispatched({
                ...key,
                kind: "ack-add",
                owner,
                at: timestamp(opts),
                identity: { attempts: attempts ?? 1 },
              }),
          ));
      } catch (error) {
        if (error instanceof EffectDispatchRejectedError) return;
        if (current()) failed(opts, key, "ack-add", content, error, owner);
        return;
      }
      if (!current()) return;
      opts.state.recordPrCommandReactionAdded({
        ...ack,
        ...(reaction ? { reaction_id: reaction.id } : {}),
        ...(reconciliation ? { reconciliation } : {}),
      });
    }
    if (!(await removeOwned(opts, commentId, owner, current))) return;
    if (current() && !receipt.acked_at) opts.state.markPrCommandAcked({ ...key, owner });
  });
}

async function removeOwned(
  opts: ReactionOptions,
  commentId: string,
  owner: string,
  owns: () => boolean,
  content: "eyes" | "+1" = "eyes",
): Promise<boolean> {
  const key = keyFor(opts, commentId);
  const effect: "eyes-delete" | "review-success-delete" =
    content === "eyes" ? "eyes-delete" : "review-success-delete";
  const eyesKey = { ...key, owner, content };
  const eyes = opts.state.getPrCommandReaction(eyesKey);
  if (!eyes || eyes.removed_at) return true;
  if (!prepare(opts, key, effect, owner)) return false;
  let attempts = opts.state.getCommandEffect({ ...key, effect })?.attempts;
  let advance = false;
  // Receipt creation is independent of the effect lease. S must yield to L,
  // even if the new receipt already has a confirmed reply when reads resume.
  const lane = policyFor(opts, key, effect, true).owner;
  const authorized = () => {
    if (!owns()) return false;
    const fresh = policyFor(opts, key, effect, true);
    return fresh.allowed && fresh.owner === lane;
  };
  try {
    const cleanup = eyesCleanupPolicy({
      storedId: eyes.reaction_id,
      actorLogin: opts.expectedBotLogin ?? opts.replyAuthorLogin,
    });
    if (cleanup === "unattributed")
      throw new Error("Eyes cleanup requires a stored reaction id or trusted actor identity");
    // Confirmation must begin after settlement, including when deleting a saved id.
    const unsettledAtListing =
      content === "eyes"
        ? opts.state.hasUnresolvedEyes(key)
        : !!opts.state.getCommandEffect({ ...key, effect: "ack-add" })?.attempted_at && !eyes.added_at;
    // Known actors also discover late own reactions; a saved id needs no listing authority.
    const deletion = reactionDeletionPolicy({
      storedId: eyes.reaction_id,
      actorLogin: opts.expectedBotLogin ?? opts.replyAuthorLogin,
    });
    let listing: Awaited<ReturnType<typeof ownReactions>> | undefined;
    let discoveryError: unknown;
    if (cleanup === "list") {
      try {
        // A positive trusted +1 match can settle a legacy ack even on a capped
        // page. Whole-cleanup completion still validates a complete listing below.
        listing = await ownReactions(opts, commentId, content, content === "+1" ? "ack-add" : "eyes-delete");
      } catch (error) {
        // Discovery cannot revoke independent authority from our recorded POST.
        discoveryError = error;
      }
    }
    if (!authorized()) return false;
    const ids = reactionDeletionIds(
      deletion.deleteStored ? eyes.reaction_id : null,
      listing?.found.map((r) => r.id) ?? [],
    );
    for (const id of ids) {
      opts.state.recordPrCommandReactionIdentity({ ...eyesKey, reaction_id: id });
      if (!authorized()) return false;
      if (content === "+1" && unsettledAtListing && listing?.found.some((r) => r.id === id)) {
        // Genuine trusted discovery settles legacy ack-add under its existing
        // match-sufficient contract, not synthetic evidence. This pass still
        // cannot complete cleanup: its listing began before that settlement.
        opts.state.recordPrCommandReactionAdded({
          ...eyesKey,
          reaction_id: id,
          reconciliation: listing.reconciliation,
        });
      }
      if (!opts.vcs.deleteIssueCommentReaction) throw new Error("Eyes deletion unavailable");
      if (attempts !== undefined) {
        if (
          !opts.state.refreshCommandEffect({
            ...key,
            effect,
            owner,
            at: timestamp(opts),
            attempts,
            advance,
          })
        )
          return false;
        if (advance) attempts++;
      }
      advance = true;
      const dispatch = {
        ...key,
        kind: effect,
        owner,
        identity: { attempts: attempts ?? 1, lane, reaction_id: id },
      };
      const remove = opts.vcs.deleteIssueCommentReaction.bind(opts.vcs);
      const result = await effectWrite(
        () =>
          remove(opts.ref, commentId, id, {
            beforeWrite: effectWriteFence(owns, () =>
              opts.state.prepareEffectDispatch({ ...dispatch, owns, at: timestamp(opts) }),
            ),
          }),
        () => opts.state.settleEffectNotDispatched({ ...dispatch, at: timestamp(opts) }),
      );
      if (result !== "deleted" && result !== "missing") throw new Error("Eyes deletion unconfirmed");
      if (!authorized()) return false;
      opts.state.recordPrCommandReactionDeleted({ ...eyesKey, reaction_id: id });
    }
    if (!authorized()) return false;
    if (discoveryError && deletion.requiresCompleteListing) throw discoveryError;
    opts.state.recordPrCommandReactionRemoved({
      ...eyesKey,
      cleanup: {
        unresolvedBefore: unsettledAtListing,
        listed: !!listing,
        listingRequired: deletion.requiresCompleteListing,
        ...(listing ? { reconciliation: listing.reconciliation } : {}),
        deletedIds: [...ids],
      },
    });
    return true;
  } catch (error) {
    if (error instanceof EffectDispatchRejectedError) return false;
    if (owns()) failed(opts, key, effect, content, error, owner);
    return false;
  }
}

/** Silent retirement is the only exception to the confirmed-reply cleanup gate. */
export async function removeCommandEyes(
  opts: ReactionOptions,
  commentId: string,
  owns: () => boolean,
): Promise<boolean> {
  return (
    (await owned(opts, commentId, owns, (owner, current) => removeOwned(opts, commentId, owner, current))) ??
    false
  );
}

/** G/S discovery is persisted, independent of capacity, receipt creation and PR reads. */
export async function recoverCommandEyes(opts: ReactionOptions, owns: () => boolean): Promise<void> {
  for (const key of opts.state.listCommandEyesWork(timestamp(opts), {
    repo: opts.ref.repo,
    pr: opts.ref.number,
  })) {
    if (!owns()) return;
    const c = opts.state.getPrCommand(key);
    const w = participatingWebhook(opts.state.getCommandWebhook(key), c);
    // Only webhook S maintenance resolves fresh App cleanup identity after withdrawal.
    if (w?.retirement_reason === "unconfigured") continue;
    if (w && ["cancelled", "untrusted", "expired"].includes(w.status))
      await removeCommandEyes(opts, key.comment_id, owns);
    else await addCommandEyes(opts, key.comment_id, owns);
  }
}
