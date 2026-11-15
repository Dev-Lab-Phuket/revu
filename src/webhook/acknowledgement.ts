import type { CommandExecutorOptions } from "../feedback/command-executor.ts";
import { addCommandEyes } from "../feedback/command-reactions.ts";
import { parseCommand } from "../feedback/commands.ts";
import { authorizeCommand, isRevuAuthored } from "../feedback/trust.ts";
import type { StateDb } from "../state/db.ts";
import type { PrInfo, VcsProvider } from "../vcs/provider.ts";
import { retireWebhookCommand } from "./retirement.ts";
import type { WebhookDelivery } from "./types.ts";
import type { WebhookWorkContext } from "./worker.ts";

export interface WebhookAcknowledgementOptions {
  state: StateDb;
  vcs: VcsProvider;
  maxCommandAgeHours: number;
  expectedBotLogin: string;
  teachers?: Set<string>;
  now?: () => number;
}

/** Read-only authorization precedes every reaction; this module has no Runner/host import. */
export async function acknowledgeWebhook(
  options: WebhookAcknowledgementOptions,
  delivery: WebhookDelivery,
  context: WebhookWorkContext,
): Promise<void> {
  const now = options.now ?? Date.now;
  const timestamp = () => new Date(now()).toISOString();
  const retire = (status: "expired" | "cancelled" | "untrusted") =>
    retireWebhookCommand(options, delivery, context, status, now());
  const transition = (status: "superseded" | "queued") => {
    if (!context.owns()) return;
    if (
      !options.state.transitionWebhookDelivery({
        delivery_id: delivery.delivery_id,
        claim_generation: delivery.claim_generation,
        claim_lane: delivery.claim_lane,
        owner: context.owner,
        status,
        now: timestamp(),
      })
    )
      throw new Error("Webhook acknowledgement transition rejected");
  };
  if (!context.owns()) return;
  const key = { repo: delivery.repo, pr: delivery.pr, comment_id: delivery.comment_id };
  if (options.state.getPrCommand(key)) {
    transition("superseded");
    return;
  }
  if (now() - Date.parse(delivery.created_at) > options.maxCommandAgeHours * 3_600_000) {
    await retire("expired");
    return;
  }
  const ref = { repo: delivery.repo, number: delivery.pr };
  let pr: PrInfo | undefined;
  let comment: Awaited<ReturnType<NonNullable<VcsProvider["getIssueComment"]>>>;
  let lookupFailed = false;
  let readFailed = false;
  let readingComment = true;
  try {
    if (!options.vcs.getIssueComment) throw new Error("comment lookup unavailable");
    comment = await options.vcs.getIssueComment(ref, delivery.comment_id);
    if (!context.owns()) return;
    if (
      !comment ||
      parseCommand(comment.body)?.command !== delivery.command ||
      comment.author.login.toLowerCase() !== delivery.actor.toLowerCase()
    ) {
      await retire("cancelled");
      return;
    }
    readingComment = false;
    pr = await options.vcs.prInfo(ref);
    if (!context.owns()) return;
    const trusted = await authorizeCommand({
      author: comment.author.login,
      association: comment.author_association,
      self: isRevuAuthored({ body: comment.body, author: comment.author.login }, options.expectedBotLogin),
      authorIsBot: comment.author.type.toLowerCase() === "bot",
      performedViaGithubApp: !!comment.performed_via_github_app,
      command: delivery.command,
      prAuthor: pr.author,
      teachers: options.teachers ?? new Set(),
      permissions: new Map(),
      provider: options.vcs,
      ref: pr,
      onFailure: () => {
        lookupFailed = true;
      },
    });
    if (!context.owns()) return;
    if (!lookupFailed && !trusted) {
      await retire("untrusted");
      return;
    }
  } catch (error) {
    const status = error && typeof error === "object" && "status" in error ? error.status : undefined;
    if (readingComment && (status === 404 || /\bHTTP 404\b/.test(String(error)))) {
      await retire("cancelled");
      return;
    }
    lookupFailed = true;
    readFailed = true;
  }
  if (!context.owns()) return;
  if (lookupFailed) {
    const permissionAttempts = readFailed
      ? 0
      : options.state.recordWebhookPermissionFailure({
          delivery_id: delivery.delivery_id,
          claim_generation: delivery.claim_generation,
          claim_lane: delivery.claim_lane,
          owner: context.owner,
          now: timestamp(),
        });
    if (!readFailed && permissionAttempts >= 4) await retire("untrusted");
    else if (
      !options.state.transitionWebhookDelivery({
        delivery_id: delivery.delivery_id,
        claim_generation: delivery.claim_generation,
        claim_lane: delivery.claim_lane,
        owner: context.owner,
        status: "deferred",
        now: timestamp(),
        ...(permissionAttempts ? { permissionAttempt: permissionAttempts } : {}),
        error: readFailed
          ? "Live GitHub read unavailable; check App access and connectivity"
          : "Live command authorization unavailable",
      })
    )
      throw new Error("Webhook acknowledgement transition rejected");
    return;
  }
  if (!pr) return;
  const reactionOptions: CommandExecutorOptions = {
    post: true,
    now,
    ref: pr,
    state: options.state,
    vcs: options.vcs,
    expectedBotLogin: options.expectedBotLogin,
    review: async () => {
      throw new Error("acknowledgement cannot execute commands");
    },
    acquireReviewLease: () => false,
  };
  if (
    !options.state.recordWebhookHead({
      delivery_id: delivery.delivery_id,
      claim_generation: delivery.claim_generation,
      claim_lane: delivery.claim_lane,
      owner: context.owner,
      head: pr.head_sha,
    })
  )
    throw new Error("Webhook head transition rejected");
  await addCommandEyes(reactionOptions, delivery.comment_id, context.owns);
  transition("queued");
}
