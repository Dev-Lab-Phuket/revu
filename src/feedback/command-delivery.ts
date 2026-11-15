import { randomUUID } from "node:crypto";
import {
  GITHUB_COMMENT_BODY_LIMIT,
  type IssueComment,
  type PrRef,
  VcsWriteNotDispatched,
} from "../vcs/provider.ts";
import {
  DELIVERY_WINDOW_MS,
  EffectDispatchRejectedError,
  compositePhase,
  effectPolicy,
  effectWrite,
  effectWriteFence,
  leaseOwnership,
  retryDelay,
  successfulReview,
} from "../webhook/lifecycle.ts";
import type { CommandExecutorOptions } from "./command-executor.ts";
import { addCommandEyes, completeCommandReactions } from "./command-reactions.ts";
import { normalizeLogin } from "./trust.ts";

/** REST delivery uses persisted conversation identity, never execution PR metadata. */
export type CommandDeliveryOptions = Pick<
  CommandExecutorOptions,
  | "post"
  | "dryRun"
  | "state"
  | "vcs"
  | "now"
  | "ownsCommand"
  | "onDiagnostic"
  | "replyAuthorLogin"
  | "expectedBotLogin"
> & { ref: PrRef };

const DELIVERY_FIX =
  "Check App Issues:write permission and unlock the conversation; re-arm terminal delivery after fixing access.";

/** Shared poll/webhook retry policy; attempts are one-based. */
export function commandDeliveryDelay(attempts: number): number {
  return retryDelay("D", Math.max(1, attempts));
}

function deliveryError(error: unknown, stuck: boolean): string {
  // Keep the operator action inside the state's bounded 2,000-character field.
  const reason = String(error).slice(0, 1_500);
  return stuck ? `${reason}. ${DELIVERY_FIX}` : reason;
}

export function commandReplyMarker(commentId: string): string {
  if (!/^[\w-]+$/.test(commentId)) throw new Error("invalid source command ID");
  return `<!-- revu:command-reply:${commentId} -->`;
}

export function markedCommandReply(text: string, commentId: string): string {
  const marker = commandReplyMarker(commentId);
  const suffix = `\n\n${marker}`;
  // Also upgrades legacy pending replies without duplicating an existing suffix.
  const source = text.trimEnd().endsWith(marker) ? text.trimEnd().slice(0, -marker.length).trimEnd() : text;
  const room = GITHUB_COMMENT_BODY_LIMIT - Buffer.byteLength(suffix);
  let body = "";
  let bytes = 0;
  for (const char of source) {
    const size = Buffer.byteLength(char);
    if (bytes + size > room) break;
    body += char;
    bytes += size;
  }
  return body.trimEnd() + suffix;
}

function permanent(error: unknown): boolean {
  if (error instanceof VcsWriteNotDispatched) return false;
  const status = error && typeof error === "object" && "status" in error ? error.status : undefined;
  if (typeof status === "number") return [401, 403, 404, 410, 422].includes(status);
  // gh errors include request arguments: only explicit HTTP diagnostics prove rejection.
  return /\bHTTP\s+(?:401|403|404|410|422)\b/i.test(String(error));
}

async function deliverReactions(
  opts: CommandDeliveryOptions,
  commentId: string,
  owns: () => boolean,
  owner: string,
): Promise<void> {
  const key = { repo: opts.ref.repo, pr: opts.ref.number, comment_id: commentId };
  const receipt = opts.state.getPrCommand(key);
  if (!receipt) return;
  const now = opts.now?.() ?? Date.now();
  if (receipt.stuck_at) return;
  await completeCommandReactions(opts, commentId, owns);
  const fresh = opts.state.getPrCommand(key);
  if (
    !owns() ||
    !fresh ||
    fresh.stuck_at ||
    (fresh.acked_at &&
      (!successfulReview(fresh) ||
        (opts.state.getPrCommandReaction({ ...key, content: "+1" })?.removed_at &&
          (!opts.state.getPrCommandReaction({ ...key, content: "eyes" }) ||
            opts.state.getPrCommandReaction({ ...key, content: "eyes" })?.removed_at))))
  )
    return;
  // Ack and eyes cleanup are independently scheduled effects. The receipt is
  // only a discovery index after reply confirmation, never a second backoff.
  const ack = opts.state.getPrCommandReaction({
    ...key,
    content: receipt.status === "completed" ? "+1" : "confused",
  });
  const eyes = opts.state.getPrCommandReaction({ ...key, content: "eyes" });
  const effects = successfulReview(fresh)
    ? [
        ...(!ack?.removed_at ? ["review-success-delete"] : []),
        ...(eyes && !eyes.removed_at ? ["eyes-delete"] : []),
      ]
    : [ack?.added_at ? "eyes-delete" : "ack-add"];
  // The receipt indexes the earliest unfinished effect, not a preferred content.
  const pending = effects
    .map((effect) => opts.state.getCommandEffect({ ...key, effect }))
    .sort(
      (a, b) =>
        (a?.next_at ? Date.parse(a.next_at) : now + commandDeliveryDelay(1)) -
        (b?.next_at ? Date.parse(b.next_at) : now + commandDeliveryDelay(1)),
    )[0];
  const started = Date.parse(
    (receipt.acked_at && successfulReview(receipt) ? pending?.started_at : null) ??
      receipt.delivery_started_at ??
      receipt.updated_at,
  );
  opts.state.recordPrCommandDeliveryError({
    ...key,
    error: `Acknowledgement or eyes cleanup unavailable. ${DELIVERY_FIX}`,
    stuck: !Number.isFinite(started) || now - started >= DELIVERY_WINDOW_MS,
    owner,
    next_delivery_at: pending?.next_at ?? new Date(now + commandDeliveryDelay(1)).toISOString(),
  });
}

/** Delivery has its own durable lease, independent of command execution/review. */
export async function deliverCommand(opts: CommandDeliveryOptions, commentId: string): Promise<void> {
  if (!opts.post || opts.dryRun) return;
  const key = { repo: opts.ref.repo, pr: opts.ref.number, comment_id: commentId };
  const lease = { ...key, owner: randomUUID() };
  if (
    !opts.state.acquirePrCommandDelivery({
      ...lease,
      staleBefore: new Date((opts.now?.() ?? Date.now()) - 10 * 60_000).toISOString(),
    })
  )
    return;
  const owns = leaseOwnership(
    () => (opts.ownsCommand?.() ?? true) && opts.state.renewPrCommandDelivery(lease),
    (error) => opts.onDiagnostic?.(`delivery lease lost: ${String(error ?? "renewal rejected")}`),
  );
  const heartbeat = setInterval(owns, 60_000);
  heartbeat.unref?.();
  try {
    await deliverOwnedCommand(opts, commentId, owns, lease.owner);
  } finally {
    clearInterval(heartbeat);
    opts.state.releasePrCommandDelivery(lease);
  }
}

/** Delivery-only recovery: this function never calls any command callback. */
async function deliverOwnedCommand(
  opts: CommandDeliveryOptions,
  commentId: string,
  owns: () => boolean,
  owner: string,
): Promise<void> {
  const key = { repo: opts.ref.repo, pr: opts.ref.number, comment_id: commentId };
  let receipt = opts.state.getPrCommand(key);
  if (!receipt || !owns() || receipt.stuck_at) return;
  const phase = compositePhase(opts.state.getCommandWebhook(key), receipt);
  const replyPolicy = effectPolicy(
    { phase, replyConfirmed: !!receipt.reply_posted_at, due: receipt.next_delivery_at },
    "reply",
    new Date((opts.now ?? Date.now)()).toISOString(),
  );
  // L owns independent eyes/reply schedules; reply backoff cannot gate eyes recovery.
  const eyesIntent = opts.state.getPrCommandReaction({ ...key, content: "eyes" });
  if (eyesIntent && !eyesIntent.added_at && !eyesIntent.removed_at && !receipt.reply_posted_at)
    await addCommandEyes(opts, commentId, owns);
  if (!owns()) return;
  if (!replyPolicy.allowed && !receipt.reply_posted_at && !receipt.reply_attempted_at) return;
  if (receipt.reply_posted_at) {
    await deliverReactions(opts, commentId, owns, owner);
    return;
  }
  if (receipt.reply_kind === "review") {
    // The terminal kind is persisted only from explicit posted-review evidence.
    opts.state.markPrCommandReplyPosted({
      ...key,
      owner,
      reply_kind: "review",
      at: new Date((opts.now ?? Date.now)()).toISOString(),
    });
    await deliverReactions(opts, commentId, owns, owner);
    return;
  }
  if (receipt.stuck_at) return;
  const now = opts.now?.() ?? Date.now();
  if (receipt.next_delivery_at && Date.parse(receipt.next_delivery_at) > now) return;
  if (!receipt.reply) {
    opts.state.recordPrCommandDeliveryError({
      ...key,
      owner,
      stuck: true,
      error:
        "Terminal receipt has no text or explicit posted-review evidence; repair receipt before retrying delivery.",
    });
    return;
  }
  const started = Date.parse(receipt.delivery_started_at ?? receipt.reply_attempted_at ?? receipt.updated_at);
  const expired = !Number.isFinite(started) || now - started >= DELIVERY_WINDOW_MS;
  const fail = (error: unknown, reconciliation = false) => {
    if (!owns()) return;
    const stuck = permanent(error) || expired;
    const saved = opts.state.getPrCommand(key);
    const attempts = (saved?.delivery_attempts ?? 0) + (reconciliation ? 1 : 0);
    const due =
      !reconciliation && saved?.next_delivery_at
        ? saved.next_delivery_at
        : new Date(now + commandDeliveryDelay(attempts)).toISOString();
    opts.state.recordPrCommandDeliveryError({
      ...key,
      owner,
      stuck,
      reconciliation,
      next_delivery_at: due,
      error: deliveryError(error, stuck),
    });
  };
  // Reconcile ambiguous success even when the retry window has expired.
  if (receipt.reply_attempted_at) {
    try {
      const author = opts.replyAuthorLogin ?? opts.expectedBotLogin;
      if (!author || !opts.vcs.listIssueComments)
        throw new Error("Cannot reconcile reply without trusted reply author and issue comment listing");
      const since = new Date(Date.parse(receipt.reply_attempted_at) - 2 * 60_000).toISOString();
      const comments = await opts.vcs.listIssueComments(opts.ref, { since });
      if (!owns()) return;
      const marker = commandReplyMarker(commentId);
      const found = comments.find(
        (comment) =>
          normalizeLogin(comment.author.login) === normalizeLogin(author) &&
          comment.body.trimEnd().endsWith(marker),
      );
      if (found) {
        opts.state.markPrCommandReplyPosted({
          ...key,
          owner,
          reply_kind: "text",
          reply_comment_id: found.id,
          at: new Date((opts.now ?? Date.now)()).toISOString(),
        });
        await deliverReactions(opts, commentId, owns, owner);
        return;
      }
    } catch (error) {
      fail(error, true);
      return;
    }
  }
  if (expired) {
    opts.state.recordPrCommandDeliveryError({
      ...key,
      owner,
      stuck: true,
      error:
        "Terminal reply unconfirmed after 24 hours. Check App Issues:write permission and conversation lock; re-arm delivery after fixing access.",
    });
    return;
  }
  const reply = markedCommandReply(receipt.reply, commentId);
  if (!opts.state.normalizePrCommandReply({ ...key, owner, reply }))
    throw new Error("Reply normalization ownership rejected; reread and retry");
  opts.state.recordPrCommandReplyAttempt({
    ...key,
    owner,
    at: new Date((opts.now ?? Date.now)()).toISOString(),
    reply_kind: "text",
  });
  const attempt = opts.state.getPrCommand(key)?.delivery_attempts ?? 1;
  const previousReplyAttempt = receipt.reply_attempted_at;
  let posted: IssueComment;
  try {
    if (!opts.vcs.postIssueComment) throw new Error("Issue comment posting is unavailable");
    const dispatch = {
      ...key,
      kind: "reply" as const,
      owner,
      identity: { attempts: attempt, previousReplyAttempt },
    };
    const post = opts.vcs.postIssueComment.bind(opts.vcs);
    posted = await effectWrite(
      () =>
        post(opts.ref, reply, {
          beforeWrite: effectWriteFence(owns, () =>
            opts.state.prepareEffectDispatch({
              ...dispatch,
              owns,
              at: new Date((opts.now ?? Date.now)()).toISOString(),
            }),
          ),
        }),
      () =>
        opts.state.settleEffectNotDispatched({
          ...dispatch,
          at: new Date((opts.now ?? Date.now)()).toISOString(),
        }),
    );
    if (!posted?.id) throw new Error("Reply POST returned no confirmation ID");
  } catch (error) {
    if (error instanceof EffectDispatchRejectedError) return;
    fail(error);
    return;
  }
  if (!owns()) return;
  // A persistence failure after POST must remain ambiguous and reconcile next time.
  opts.state.markPrCommandReplyPosted({
    ...key,
    owner,
    reply_kind: "text",
    reply_comment_id: posted.id,
    at: new Date((opts.now ?? Date.now)()).toISOString(),
  });
  receipt = opts.state.getPrCommand(key);
  if (receipt?.reply_posted_at) await deliverReactions(opts, commentId, owns, owner);
}
