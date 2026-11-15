import { randomUUID } from "node:crypto";
import { deliverCommand } from "../feedback/command-delivery.ts";
import type { CommandExecutorOptions } from "../feedback/command-executor.ts";
import type { CommandHostInput } from "../feedback/command-host.ts";
import { buildCommandHost } from "../feedback/command-host.ts";
import { parseCommand } from "../feedback/commands.ts";
import { authorizeCommand, isRevuAuthored } from "../feedback/trust.ts";
import type { StateDb } from "../state/db.ts";
import type { IssueComment, PrInfo } from "../vcs/provider.ts";
import {
  COMMAND_START_FAILURE,
  LIVE_PR_READ_TABLE,
  WEBHOOK_DEFERRAL_TABLE,
  commandStartExpired,
  commandStartFailure,
  compositePhase,
  isExecutionRetryPhase,
} from "./lifecycle.ts";
import { retireWebhookCommand } from "./retirement.ts";
import { WEBHOOK_COMMAND_DEADLINE_MS, type WebhookDelivery } from "./types.ts";
import type { WebhookWorkContext } from "./worker.ts";

export const WEBHOOK_CAPACITY_EXHAUSTED = COMMAND_START_FAILURE;
export const WEBHOOK_SHUTDOWN_REPLY = "Interrupted by shutdown; comment `@revu review` again.";

async function interruptible<T>(read: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const work = read();
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    // The provider may have aborted synchronously while starting the read.
    if (signal.aborted) abort();
  });
  try {
    return await Promise.race([work, cancelled]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export interface WebhookExecutionOptions {
  mode: "ack-only" | "execute";
  state: StateDb;
  host: Omit<CommandHostInput, "pr">;
  now?: () => number;
}

/** Terminal refusals claim and persist before using shared delivery-only helpers. */
export async function finishWebhookCommand(
  opts: CommandExecutorOptions,
  delivery: WebhookDelivery,
  context: WebhookWorkContext,
  reply: string,
  status: "refused" | "failed" = "refused",
): Promise<void> {
  if (!context.owns()) return;
  const key = { repo: delivery.repo, pr: delivery.pr, comment_id: delivery.comment_id };
  const token = randomUUID();
  if (
    !(opts.claimCommand ?? ((input) => opts.state.claimPrCommand(input)))({
      ...key,
      command: delivery.command,
      actor: delivery.actor,
      target_head: opts.ref.head_sha,
      body_digest: delivery.body_digest,
      created_at: delivery.created_at,
      claim_token: token,
    })
  ) {
    const existing = opts.state.getPrCommand(key);
    if (!existing)
      throw new Error("Webhook command claim rejected without receipt; retry ownership discovery");
    if (existing.status !== "claimed") await deliverCommand(opts, delivery.comment_id);
    else throw new Error("Webhook command claim is owned by another executor; retry settlement");
    return;
  }
  opts.onClaim?.(token, delivery.comment_id);
  if (!context.owns()) return;
  if (
    !opts.state.finishPrCommand({
      ...key,
      claim_token: token,
      status,
      result: reply,
      reply,
      at: new Date((opts.now ?? Date.now)()).toISOString(),
    })
  )
    throw new Error("Webhook command completion rejected");
  await deliverCommand(opts, delivery.comment_id);
}

export async function executeWebhook(
  options: WebhookExecutionOptions,
  delivery: WebhookDelivery,
  context: WebhookWorkContext,
): Promise<void> {
  const now = options.now ?? Date.now;
  const claimCommand: NonNullable<CommandExecutorOptions["claimCommand"]> = (input) =>
    options.state.claimWebhookPrCommand({
      ...input,
      delivery_id: delivery.delivery_id,
      claim_generation: delivery.claim_generation,
      claim_lane: delivery.claim_lane,
      owner: context.owner,
    });
  const transition = (
    status: "done" | "superseded" | "deferred",
    phase?: "execution" | "metadata" | "cleanup",
    error?: string,
  ) => {
    if (!context.owns()) return;
    if (
      !options.state.transitionWebhookDelivery({
        delivery_id: delivery.delivery_id,
        claim_generation: delivery.claim_generation,
        claim_lane: delivery.claim_lane,
        owner: context.owner,
        status,
        now: new Date(now()).toISOString(),
        ...(error ? { error } : {}),
        ...(phase ? { phase } : {}),
      })
    )
      throw new Error("Webhook execution transition rejected");
  };
  const key = { repo: delivery.repo, pr: delivery.pr, comment_id: delivery.comment_id };
  const retireSilently = (status: "cancelled" | "untrusted") =>
    retireWebhookCommand(
      {
        state: options.state,
        vcs: options.host.provider,
        now,
        ...(options.host.expectedBotLogin ? { expectedBotLogin: options.host.expectedBotLogin } : {}),
      },
      delivery,
      context,
      status,
      now(),
    );
  const expire = async (phase = delivery.retry_phase): Promise<boolean> => {
    if (
      !commandStartExpired(delivery, new Date(now()).toISOString()) ||
      options.state.getPrCommand(key) ||
      !delivery.acknowledged_head ||
      !context.owns()
    )
      return false;
    const ref: PrInfo = {
      repo: delivery.repo,
      number: delivery.pr,
      head_sha: delivery.acknowledged_head,
      base_sha: delivery.acknowledged_head,
      head_ref: "",
      base_ref: "",
      author: "",
    };
    await finishWebhookCommand(
      {
        post: true,
        state: options.state,
        ref,
        vcs: options.host.provider,
        ...(options.host.expectedBotLogin ? { expectedBotLogin: options.host.expectedBotLogin } : {}),
        acquireReviewLease: () => false,
        review: async () => {
          throw new Error("timeout cannot execute");
        },
        ownsCommand: context.owns,
        claimCommand,
        now,
      },
      delivery,
      context,
      commandStartFailure(phase),
      "failed",
    );
    transition("done");
    return true;
  };
  if (!context.owns()) return;
  const current = options.state.getWebhookDelivery(delivery.delivery_id);
  if (current?.status !== "running" || current.worker_owner !== context.owner) return;
  // Terminal delivery uses C/R identity and leases; it has no live eligibility check.
  // Complete W only through the same generation/owner-fenced terminal-receipt CAS.
  const existing = options.state.getPrCommand(key);
  if (existing) {
    const phase = compositePhase(current, existing);
    if (!LIVE_PR_READ_TABLE[phase]) {
      await deliverCommand(
        {
          post: true,
          state: options.state,
          ref: { repo: existing.repo, number: existing.pr },
          vcs: options.host.provider,
          ownsCommand: context.owns,
          now,
          ...(options.host.expectedBotLogin ? { expectedBotLogin: options.host.expectedBotLogin } : {}),
        },
        existing.comment_id,
      );
      transition("done");
    } else transition("superseded");
    return;
  }
  // Validate undispatched work before any refusal can consume its receipt, including
  // timeout refusals when PR metadata is unavailable. Existing receipts only deliver.
  let comment: IssueComment | null = null;
  if (!options.state.getPrCommand(key) && delivery.retry_phase !== "cleanup" && !delivery.dispatched_at) {
    try {
      comment = await interruptible(() => {
        if (!options.host.provider.getIssueComment) throw new Error("Comment reads unavailable");
        return options.host.provider.getIssueComment(
          { repo: delivery.repo, number: delivery.pr },
          delivery.comment_id,
        );
      }, context.signal);
    } catch (error) {
      const status = error && typeof error === "object" && "status" in error ? error.status : undefined;
      if (context.signal.aborted) transition("deferred");
      else if (status === 404 || /\bHTTP 404\b/.test(String(error))) await retireSilently("cancelled");
      else if (!(await expire()))
        transition("deferred", undefined, "Live comment read unavailable; check App access and connectivity");
      return;
    }
    if (!context.owns()) return;
    if (
      !comment ||
      parseCommand(comment.body)?.command !== delivery.command ||
      comment.author.login.toLowerCase() !== delivery.actor.toLowerCase()
    ) {
      await retireSilently("cancelled");
      return;
    }
  }
  // A fresh lookup immediately before eligibility checks, never the webhook snapshot.
  let pr: PrInfo;
  try {
    pr = await interruptible(
      () => options.host.provider.prInfo({ repo: delivery.repo, number: delivery.pr }),
      context.signal,
    );
  } catch {
    if (context.signal.aborted) {
      transition("deferred");
      return;
    }
    if (await expire("metadata")) return;
    transition("deferred", "metadata", WEBHOOK_DEFERRAL_TABLE.metadata.code);
    return;
  }
  if (!context.owns()) return;
  if (comment) {
    let lookupFailed = false;
    const trusted = await interruptible(
      () =>
        authorizeCommand({
          author: comment.author.login,
          association: comment.author_association,
          self: isRevuAuthored(
            { body: comment.body, author: comment.author.login },
            options.host.expectedBotLogin,
          ),
          authorIsBot: comment.author.type.toLowerCase() === "bot",
          performedViaGithubApp: !!comment.performed_via_github_app,
          command: delivery.command,
          prAuthor: pr.author,
          teachers: new Set(options.host.repo.teachers.map((login) => login.toLowerCase())),
          permissions: new Map(),
          provider: options.host.provider,
          ref: pr,
          onFailure: () => {
            lookupFailed = true;
          },
        }),
      context.signal,
    );
    if (!context.owns()) return;
    if (lookupFailed) {
      if (!(await expire())) transition("deferred", undefined, "Live command authorization unavailable");
      return;
    }
    if (!trusted) {
      await retireSilently("untrusted");
      return;
    }
  }
  if (
    options.mode === "execute" &&
    options.host.repo.post &&
    !delivery.dispatched_at &&
    delivery.retry_phase !== "cleanup" &&
    pr.state === undefined
  ) {
    if (!(await expire("metadata"))) transition("deferred", "metadata", WEBHOOK_DEFERRAL_TABLE.metadata.code);
    return;
  }
  const host = buildCommandHost({
    ...options.host,
    alreadyAcknowledged: true,
    promptOnlyFix: true,
    pr,
    now,
    signal: context.signal,
    ownsCommand: context.owns,
    claimCommand,
    onDispatch: (effect, preparedHead) => {
      if (
        !context.owns() ||
        !options.state.markWebhookDispatched({
          delivery_id: delivery.delivery_id,
          claim_generation: delivery.claim_generation,
          claim_lane: delivery.claim_lane,
          owner: context.owner,
          now: new Date(now()).toISOString(),
          effect,
          ...(preparedHead ? { prepared_head: preparedHead } : {}),
        })
      )
        throw new Error("Webhook ownership lost");
    },
  });
  // Delivery refusals must still post when repository execution posting is disabled.
  // Webhook fix is the §23 prompt-only free command, never the background fixer.
  const { fix: _fix, ...promptOnly } = host.opts;
  const opts: CommandExecutorOptions = { ...promptOnly, post: true, ownsCommand: context.owns };
  const cleanup = async () => {
    await deliverCommand(opts, delivery.comment_id);
    if (!context.owns()) return;
    const receipt = options.state.getPrCommand(key);
    if (receipt && receipt.status !== "claimed") transition("done");
    else transition("deferred", "cleanup");
  };
  try {
    const existing = options.state.getPrCommand(key);
    if (existing) {
      if (existing.status === "claimed") transition("superseded");
      else await cleanup();
      return;
    }
    if (delivery.retry_phase === "cleanup" || delivery.dispatched_at) {
      // Dispatched work with no surviving receipt is never replayed.
      await finishWebhookCommand(opts, delivery, context, WEBHOOK_SHUTDOWN_REPLY, "failed");
      await cleanup();
      return;
    }
    let refusal: string | undefined;
    if (options.mode === "ack-only")
      refusal = `revu received \`@revu ${delivery.command}\`; execution disabled (ack-only mode).`;
    else if (!options.host.repo.post)
      refusal = `revu received \`@revu ${delivery.command}\`; posting is disabled for this repository.`;
    else if (pr.state === "CLOSED" || pr.state === "MERGED") refusal = "PR is no longer open; not run.";
    else if (
      isExecutionRetryPhase(delivery.retry_phase) &&
      now() - Date.parse(delivery.created_at) >= WEBHOOK_COMMAND_DEADLINE_MS
    )
      refusal = commandStartFailure(delivery.retry_phase);
    if (!refusal && (delivery.command === "review" || delivery.command === "ultrareview")) {
      const blocker = options.state.commandSpendBlocker(key);
      if (blocker) refusal = `already queued (comment #${blocker})`;
    }
    if (refusal) {
      await finishWebhookCommand(
        opts,
        delivery,
        context,
        refusal,
        refusal === commandStartFailure(delivery.retry_phase) ? "failed" : "refused",
      );
      await cleanup();
      return;
    }
    if (!comment) return;
    // Shared §23 executor re-authorizes and applies lease/admission/run/cost guards.
    const processing = host.process(comment);
    let onAbort!: () => void;
    const interrupted = new Promise<"shutdown">((resolve) => {
      onAbort = () => resolve("shutdown");
      context.signal.addEventListener("abort", onAbort, { once: true });
      if (context.signal.aborted) onAbort();
    });
    let result: Awaited<typeof processing> | "shutdown";
    try {
      result = await Promise.race([processing, interrupted]);
    } finally {
      context.signal.removeEventListener("abort", onAbort);
    }
    if (result === "shutdown" || context.signal.aborted) {
      const token = host.claimToken;
      if (host.dispatched) {
        if (token) {
          if (
            !options.state.finishPrCommand({
              ...key,
              claim_token: token,
              status: "failed",
              at: new Date(now()).toISOString(),
              result: WEBHOOK_SHUTDOWN_REPLY,
              reply: WEBHOOK_SHUTDOWN_REPLY,
            })
          )
            throw new Error("Webhook command completion rejected");
        } else await finishWebhookCommand(opts, delivery, context, WEBHOOK_SHUTDOWN_REPLY, "failed");
        await cleanup();
      } else {
        if (token && !options.state.releaseUndispatchedPrCommand({ ...key, claim_token: token }))
          throw new Error("Webhook command release rejected");
        transition("deferred", undefined);
      }
      return;
    }
    if (result.dispatch === "deferred") transition("deferred", "execution");
    else if (result.dispatch === "superseded") transition("superseded");
    else if (result.dispatch === "ignored") await retireSilently("untrusted");
    else if (result.dispatch !== "lost") await cleanup();
  } finally {
    host.release();
  }
}
