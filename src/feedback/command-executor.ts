import { randomUUID } from "node:crypto";

import type { FixCommandResult } from "../fix/run.ts";
import { compareFindings, renderFixPrompt } from "../output/fix-prompt.ts";
import { SubscriptionAdmissionDeferredError } from "../runner/codex-route.ts";
import type { StateDb } from "../state/db.ts";
import {
  GITHUB_COMMENT_BODY_LIMIT,
  type IssueComment,
  type PrInfo,
  type VcsProvider,
  isRefConflictError,
} from "../vcs/provider.ts";
import {
  COMMAND_EXECUTION_LEASE_TABLE,
  COMMAND_PUBLICATION_TABLE,
  CommandDispatchDeferredError,
  type DispatchEffect,
  type PollCommentOutcome,
  effectWrite,
  effectWriteFence,
  leaseOwnership,
  pollCommentOutcome,
  pollDispatchPolicy,
} from "../webhook/lifecycle.ts";
import { deliverCommand, markedCommandReply } from "./command-delivery.ts";
import { addCommandEyes, recoverCommandEyes } from "./command-reactions.ts";
import { type RevuCommand, parseCommand, questionRefusal } from "./commands.ts";
import { selectOpenThreadFindings } from "./finding.ts";
import { authorizeCommand, isRevuAuthored } from "./trust.ts";

const MAX_COMMANDS = 100;
const NUMERIC_ID = /^\d+$/;
type CommandStatus = "completed" | "refused" | "failed";
const COMMAND_LEASE_MS = 10 * 60_000;
const COMMAND_HEARTBEAT_MS = 60_000;
const FIX_REF_RETRY_MS = 24 * 60 * 60_000;
type CommandState = Pick<
  StateDb,
  | "acquireCommandEffects"
  | "renewCommandEffects"
  | "refreshCommandEffect"
  | "releaseCommandEffects"
  | "getCommandEffect"
  | "prepareCommandEffect"
  | "prepareEffectDispatch"
  | "settleEffectNotDispatched"
  | "failCommandEffect"
  | "beginEyesAttempt"
  | "settleEyesAttempt"
  | "hasUnresolvedEyes"
  | "getCommandWebhook"
  | "listCommandEyesWork"
  | "getPrState"
  | "initializeCommandCutoff"
  | "advanceCommandCursor"
  | "claimPrCommand"
  | "commandSpendBlocker"
  | "deferPrCommand"
  | "finishPrCommand"
  | "renewPrCommand"
  | "markPrCommandReplyPosted"
  | "markPrCommandAcked"
  | "listPendingPrCommands"
  | "listClaimedPrCommands"
  | "setPrIgnored"
  | "listOpenFindings"
  | "getPrCommandFixPublication"
  | "preparePrCommandFixRecovery"
  | "getPrCommand"
  | "recordPrCommandReactionIntent"
  | "recordPrCommandReactionIdentity"
  | "recordPrCommandReactionAdded"
  | "recordPrCommandReactionDeleted"
  | "recordPrCommandReactionRemoved"
  | "recordPrCommandReactionError"
  | "getPrCommandReaction"
  | "recordPrCommandReplyAttempt"
  | "recordPrCommandDeliveryError"
  | "acquirePrCommandDelivery"
  | "renewPrCommandDelivery"
  | "releasePrCommandDelivery"
  | "normalizePrCommandReply"
>;

export interface CommandReviewIntent {
  profile: "standard" | "deep";
  full: true;
  automatic: false;
  reviewerEffort?: "high";
  correctnessSamples?: 3;
}

export interface CommandExecutorOptions {
  post: boolean;
  signal?: AbortSignal;
  ref: PrInfo;
  state: CommandState;
  vcs: VcsProvider;
  review: (intent: CommandReviewIntent) => Promise<{ runId?: string; posted?: boolean }>;
  question?: (question: string) => Promise<{
    status: CommandStatus;
    reply: string;
    runId?: string;
  }>;
  dryRun?: boolean;
  /** Injectable clock for delivery retry scheduling. */
  now?: () => number;
  /** Admission deferrals leave the command and cursor retryable; other failures are terminal. */
  preflightReview?: (intent: CommandReviewIntent) => Promise<void>;
  acquireReviewLease: () => boolean | Promise<boolean>;
  canSpend?: (command?: RevuCommand) => boolean | Promise<boolean>;
  fix?: (intent: {
    comment_id: string;
    claim_token: string;
    created_at: string;
  }) => Promise<FixCommandResult>;
  teachers?: Set<string>;
  expectedBotLogin?: string;
  /** Trusted authenticated author for text reply adoption, including gh auth. */
  replyAuthorLogin?: string;
  onDiagnostic?: (message: string) => void;
  /** Host fencing, checked before effects; omitted by polling for compatibility. */
  ownsCommand?: () => boolean;
  /** Abort in-flight host work when this command's heartbeat loses its claim. */
  onOwnershipLost?: () => void;
  /** Persist dispatch classification before invoking a spend callback. */
  beforeDispatch?: () => boolean;
  /** Fence a model-free successful result before terminal intent and reply delivery. */
  beforePublication?: (effect: DispatchEffect) => void;
  /** Single-intake command age only; polling history semantics stay unchanged. */
  maxCommandAgeHours?: number;
  /** Trusted webhook host already admitted this command; its execution deadline applies instead. */
  alreadyAcknowledged?: boolean;
  /** Host-owned atomic claim implementation; polling uses the ordinary receipt claim. */
  claimCommand?: CommandState["claimPrCommand"];
  /** Host-owned claim observation for fenced interruption recovery. */
  onClaim?: (token: string, commentId: string) => void;
}

export interface CommandExecutorResult {
  reviewRan: boolean;
  dispatch?: "superseded" | "deferred" | "terminal" | "ignored" | "lost";
  command?: RevuCommand;
  status?: CommandStatus | "initialized" | "inert";
}

interface Receipt {
  comment_id: string;
  command: RevuCommand;
  status: CommandStatus;
  claim_token: string | null;
  claimed_at: string | null;
  reply: string | null;
  reply_posted_at: string | null;
  acked_at: string | null;
}

interface Cursor {
  since: string;
  id: string;
}

export async function processPrCommands(opts: CommandExecutorOptions): Promise<CommandExecutorResult> {
  if (
    !opts.post ||
    opts.dryRun ||
    !opts.vcs.listIssueComments ||
    !opts.vcs.postIssueComment ||
    !opts.vcs.addIssueCommentReaction
  )
    return { reviewRan: false, status: "inert" };

  if (opts.signal?.aborted) return { reviewRan: false, dispatch: "lost" };
  await recoverCommandDelivery(opts);
  if (opts.signal?.aborted || (opts.ownsCommand && !opts.ownsCommand()))
    return { reviewRan: false, dispatch: "lost" };
  const prior = opts.state.getPrState(opts.ref.repo, opts.ref.number);
  const since = prior?.commands_since;
  const afterId = prior?.commands_after_id;
  const comments = await opts.vcs.listIssueComments(opts.ref, since && afterId ? { since } : undefined);
  if (opts.signal?.aborted || (opts.ownsCommand && !opts.ownsCommand()))
    return { reviewRan: false, dispatch: "lost" };
  if (!since || !afterId) {
    const cursor = latestCommentCursor(comments, opts.onDiagnostic);
    opts.state.initializeCommandCutoff({
      repo: opts.ref.repo,
      number: opts.ref.number,
      since: cursor.since,
      since_id: cursor.id,
      after_id: highestCommentId(comments, opts.onDiagnostic),
    });
    return { reviewRan: false, status: "initialized" };
  }

  const persisted: Cursor = { since: canonicalTime(since), id: canonicalId(prior?.commands_since_id ?? "0") };
  if (prior?.commands_since_id === null)
    opts.state.advanceCommandCursor({
      repo: opts.ref.repo,
      number: opts.ref.number,
      since: persisted.since,
      since_id: persisted.id,
    });
  const permissions = new Map<string, boolean>();
  const candidates = comments
    .flatMap((comment) => {
      const id = numericCommentId(comment.id);
      if (id === undefined) {
        opts.onDiagnostic?.(`invalid issue comment ID: ${comment.id}`);
        return [];
      }
      const cursor = { since: canonicalTime(comment.updated_at), id: id.toString() };
      return compareCursor(cursor, persisted) > 0 ? [{ comment, cursor, id }] : [];
    })
    .sort((a, b) => compareCursor(a.cursor, b.cursor))
    .slice(0, MAX_COMMANDS);
  let safe = persisted;
  const persistSafe = () => {
    if (compareCursor(safe, persisted) <= 0) return;
    if (
      !opts.state.advanceCommandCursor({
        repo: opts.ref.repo,
        number: opts.ref.number,
        since: safe.since,
        since_id: safe.id,
        expected: { since: persisted.since, since_id: persisted.id },
      })
    ) {
      const current = opts.state.getPrState(opts.ref.repo, opts.ref.number);
      if (
        !current?.commands_since ||
        current.commands_since_id === null ||
        compareCursor({ since: current.commands_since, id: current.commands_since_id }, safe) < 0
      )
        throw new Error("Command cursor CAS rejected; retry from the persisted watermark");
    }
  };
  for (const { comment, cursor, id } of candidates) {
    const outcome =
      id <= BigInt(afterId)
        ? pollCommentOutcome("cutoff", { reviewRan: false } as CommandExecutorResult)
        : await processComment(opts, comment, permissions);
    // Never process later comments across a hole, even when they could finish.
    if (outcome.cursor === "keep") {
      persistSafe();
      return outcome.result;
    }
    safe = cursor;
    if (!outcome.result.command) continue;
    persistSafe();
    return outcome.result;
  }
  persistSafe();
  return { reviewRan: false };
}

/** Process supplied intake without applying or mutating polling watermarks. */
export async function processPrCommand(
  opts: CommandExecutorOptions,
  comment: IssueComment,
): Promise<CommandExecutorResult> {
  if (opts.ownsCommand && !opts.ownsCommand()) return { reviewRan: false, dispatch: "lost" };
  const ageLimit = opts.maxCommandAgeHours ?? 24;
  if (!Number.isFinite(ageLimit) || ageLimit <= 0) throw new Error("invalid command age limit");
  const created = Date.parse(comment.created_at);
  if (
    !Number.isFinite(created) ||
    (!opts.alreadyAcknowledged && (opts.now ?? Date.now)() - created > ageLimit * 3_600_000)
  )
    return { reviewRan: false, dispatch: "ignored" };
  // Webhooks bypass poll cutoffs, but never immutable receipt deduplication.
  if (opts.state.getPrCommand({ repo: opts.ref.repo, pr: opts.ref.number, comment_id: comment.id }))
    return { reviewRan: false, dispatch: "superseded" };
  const outcome = await processComment(opts, comment, new Map());
  return {
    ...outcome.result,
    dispatch:
      outcome.result.dispatch ??
      (outcome.cursor === "keep" ? "deferred" : outcome.result.status ? "terminal" : "ignored"),
  };
}

async function processComment(
  opts: CommandExecutorOptions,
  comment: IssueComment,
  permissions: Map<string, boolean>,
): Promise<PollCommentOutcome<CommandExecutorResult>> {
  if (opts.signal?.aborted) return pollCommentOutcome("aborted", { reviewRan: false, dispatch: "lost" });
  if (opts.ownsCommand && !opts.ownsCommand())
    return pollCommentOutcome("lost", { reviewRan: false, dispatch: "lost" });
  if (!opts.post || opts.dryRun || !opts.vcs.postIssueComment || !opts.vcs.addIssueCommentReaction)
    return pollCommentOutcome("inert", { reviewRan: false, status: "inert" });
  if (isRevuAuthored({ body: comment.body, author: comment.author.login }, opts.expectedBotLogin))
    return pollCommentOutcome("not-command", { reviewRan: false });
  const parsed = parseCommand(comment.body);
  if (!parsed || numericCommentId(comment.id) === undefined)
    return pollCommentOutcome("not-command", { reviewRan: false });
  const key = { repo: opts.ref.repo, pr: opts.ref.number, comment_id: comment.id };
  if (opts.state.getPrCommand(key))
    return pollCommentOutcome("receipt", { reviewRan: false, dispatch: "superseded" });
  let authorizationFailure: string | undefined;
  const trusted = await authorizeCommand({
    author: comment.author.login,
    association: comment.author_association,
    self: isRevuAuthored({ body: comment.body, author: comment.author.login }, opts.expectedBotLogin),
    authorIsBot: comment.author.type.toLowerCase() === "bot",
    performedViaGithubApp: !!comment.performed_via_github_app,
    command: parsed.command,
    prAuthor: opts.ref.author,
    teachers: opts.teachers ?? new Set(),
    permissions,
    provider: opts.vcs,
    ref: opts.ref,
    onFailure: (detail) => {
      authorizationFailure = detail;
    },
  });
  if (authorizationFailure) {
    opts.onDiagnostic?.(authorizationFailure);
    return pollCommentOutcome("lookup-failed", { reviewRan: false });
  }
  if (opts.signal?.aborted) return pollCommentOutcome("aborted", { reviewRan: false, dispatch: "lost" });
  if (opts.ownsCommand && !opts.ownsCommand())
    return pollCommentOutcome("lost", { reviewRan: false, dispatch: "lost" });
  let preflightFailure: string | undefined;
  if (trusted && COMMAND_EXECUTION_LEASE_TABLE[parsed.command] && !(await opts.acquireReviewLease())) {
    opts.onDiagnostic?.("review lease unavailable; command deferred");
    return pollCommentOutcome("deferred", { reviewRan: false });
  }
  if (trusted && (parsed.command === "review" || parsed.command === "ultrareview")) {
    try {
      await opts.preflightReview?.(reviewIntent(parsed.command));
    } catch (error) {
      opts.onDiagnostic?.(commandError(error));
      if (error instanceof SubscriptionAdmissionDeferredError)
        return pollCommentOutcome("deferred", { reviewRan: false, command: parsed.command });
      preflightFailure = commandError(error);
    }
  }
  const claimToken = randomUUID();
  if (opts.signal?.aborted) return pollCommentOutcome("aborted", { reviewRan: false, dispatch: "lost" });
  if (opts.ownsCommand && !opts.ownsCommand())
    return pollCommentOutcome("lost", { reviewRan: false, dispatch: "lost" });
  if (
    !trusted ||
    !(opts.claimCommand ?? ((input) => opts.state.claimPrCommand(input)))({
      repo: opts.ref.repo,
      pr: opts.ref.number,
      comment_id: comment.id,
      command: parsed.command,
      actor: comment.author.login,
      target_head: opts.ref.head_sha,
      body_digest: parsed.digest,
      ...(parsed.command === "question"
        ? { question: parsed.question, question_error: parsed.question_error }
        : {}),
      created_at: comment.created_at,
      claim_token: claimToken,
    })
  ) {
    // A rejected admission without a winning receipt is retryable (for example
    // W's persisted backoff); consuming the poll cursor would starve it when due.
    if (
      trusted &&
      !opts.state.getPrCommand({ repo: opts.ref.repo, pr: opts.ref.number, comment_id: comment.id })
    ) {
      const at = new Date((opts.now ?? Date.now)()).toISOString();
      const kind =
        pollDispatchPolicy(opts.state.getCommandWebhook(key), at) === "not-due" ? "not-due" : "deferred";
      return pollCommentOutcome(kind, { reviewRan: false, dispatch: "deferred" });
    }
    return trusted
      ? pollCommentOutcome("receipt", { reviewRan: false, dispatch: "superseded" })
      : pollCommentOutcome("refused", { reviewRan: false });
  }
  opts.onClaim?.(claimToken, comment.id);
  // The claim fence starts before reaction reconciliation: its heartbeat must
  // permanently revoke this continuation too, not only the nested effect callback.
  const owns = leaseOwnership(
    () =>
      (!opts.ownsCommand || opts.ownsCommand()) &&
      opts.state.renewPrCommand({
        repo: opts.ref.repo,
        pr: opts.ref.number,
        comment_id: comment.id,
        claim_token: claimToken,
      }),
    (error) => {
      opts.onOwnershipLost?.();
      opts.onDiagnostic?.(`command lease lost: ${String(error ?? "renewal rejected")}`);
    },
  );
  await addCommandEyes(opts, comment.id, owns);
  if (!owns())
    return pollCommentOutcome("lost", { reviewRan: false, command: parsed.command, dispatch: "lost" });
  const spendBlocker =
    parsed.command === "review" || parsed.command === "ultrareview"
      ? opts.state.commandSpendBlocker({ repo: opts.ref.repo, pr: opts.ref.number, comment_id: comment.id })
      : null;
  const result = spendBlocker
    ? await finish(
        opts,
        comment.id,
        parsed.command,
        claimToken,
        "refused",
        `already queued (comment #${spendBlocker})`,
      )
    : preflightFailure === undefined
      ? await execute(opts, comment.id, parsed.command, claimToken, comment.created_at)
      : await finish(opts, comment.id, parsed.command, claimToken, "failed", preflightFailure);
  if (opts.signal?.aborted) return pollCommentOutcome("aborted", result);
  if (result.dispatch === "lost") return pollCommentOutcome("lost", result);
  // A dispatch/admission deferral may have deleted the receipt under its token CAS.
  // Only the current durable row, not a past successful claim, permits advancement.
  if (result.dispatch === "deferred" || !opts.state.getPrCommand(key))
    return pollCommentOutcome("deferred", result);
  return pollCommentOutcome("receipt", result);
}

function reviewIntent(command: "review" | "ultrareview"): CommandReviewIntent {
  return command === "review"
    ? { profile: "standard", full: true, automatic: false }
    : { profile: "deep", full: true, automatic: false, reviewerEffort: "high", correctnessSamples: 3 };
}

async function execute(
  input: CommandExecutorOptions,
  commentId: string,
  command: RevuCommand,
  claimToken: string,
  createdAt: string,
): Promise<CommandExecutorResult> {
  let lost = false;
  const owns = leaseOwnership(() => !lost && (input.ownsCommand?.() ?? true));
  const renew = leaseOwnership(
    () =>
      owns() &&
      input.state.renewPrCommand({
        repo: input.ref.repo,
        pr: input.ref.number,
        comment_id: commentId,
        claim_token: claimToken,
      }),
    (error) => {
      lost = true;
      input.onOwnershipLost?.();
      input.onDiagnostic?.(`command lease lost: ${String(error ?? "renewal rejected")}`);
    },
  );
  const opts = { ...input, ownsCommand: owns };
  const heartbeat = setInterval(renew, COMMAND_HEARTBEAT_MS);
  heartbeat.unref?.();
  try {
    const fix = opts.fix;
    if (
      (command === "review" ||
        command === "ultrareview" ||
        command === "question" ||
        (command === "fix" && fix)) &&
      !((await opts.canSpend?.(command)) ?? true)
    )
      return finish(opts, commentId, command, claimToken, "refused", "Review budget is unavailable.");
    if (!renew()) return { reviewRan: false, command, dispatch: "lost" };
    let reviewRan = false;
    let message: string | undefined;
    let runId: string | undefined;
    let postedReview = false;
    let status: CommandStatus = "completed";
    if (command === "question") {
      const receipt = opts.state.getPrCommand({
        repo: opts.ref.repo,
        pr: opts.ref.number,
        comment_id: commentId,
      });
      if (receipt?.question_error || !receipt?.question || !opts.question)
        return finish(
          opts,
          commentId,
          command,
          claimToken,
          "refused",
          questionRefusal(receipt?.question_error),
        );
      const answer = await opts.question(receipt.question);
      return finish(opts, commentId, command, claimToken, answer.status, answer.reply, answer.runId);
    }
    if (command === "ignore") {
      opts.state.setPrIgnored({ repo: opts.ref.repo, number: opts.ref.number, ignored: true });
      message = "Ignored until @revu review.";
    } else if (command === "fix" && !fix) {
      message = await fixPrompt(opts);
    } else if (command === "fix" && fix) {
      if ((opts.ownsCommand && !opts.ownsCommand()) || (opts.beforeDispatch && !opts.beforeDispatch()))
        return { reviewRan: false, command, dispatch: "lost" };
      const result = await fix({ comment_id: commentId, claim_token: claimToken, created_at: createdAt });
      if (result.status !== "completed") {
        try {
          if (await fixPublication(opts, commentId, claimToken)) {
            opts.onDiagnostic?.("fix publication ref pending; claim retained");
            return { reviewRan: false };
          }
        } catch {
          opts.onDiagnostic?.("fix publication ref pending; claim retained");
          return { reviewRan: false };
        }
      }
      status = result.status;
      message = renderFixResult(result);
    } else if (command === "review" || command === "ultrareview") {
      opts.state.setPrIgnored({ repo: opts.ref.repo, number: opts.ref.number, ignored: false });
      if ((opts.ownsCommand && !opts.ownsCommand()) || (opts.beforeDispatch && !opts.beforeDispatch()))
        return { reviewRan: false, command, dispatch: "lost" };
      const result = await opts.review(reviewIntent(command));
      runId = result.runId;
      postedReview = result.posted === true;
      message = "Review completed without posting a review.";
      reviewRan = true;
    }
    const publication = COMMAND_PUBLICATION_TABLE[command];
    if (status === "completed" && publication) {
      if (!renew() || (!fix && opts.beforeDispatch && !opts.beforeDispatch()))
        return { reviewRan: false, command, dispatch: "lost" };
      opts.beforePublication?.(publication);
    }
    return finish(
      opts,
      commentId,
      command,
      claimToken,
      status,
      message ?? "",
      runId,
      reviewRan,
      postedReview,
    );
  } catch (error) {
    if (!owns()) return { reviewRan: false, command, dispatch: "lost" };
    if (error instanceof CommandDispatchDeferredError) {
      opts.onDiagnostic?.(error.message);
      return { reviewRan: false, command, dispatch: "deferred" };
    }
    if (
      (command === "review" || command === "ultrareview") &&
      error instanceof SubscriptionAdmissionDeferredError
    ) {
      opts.state.deferPrCommand({
        repo: opts.ref.repo,
        pr: opts.ref.number,
        comment_id: commentId,
        claim_token: claimToken,
      });
      opts.onDiagnostic?.(commandError(error));
      return { reviewRan: false, command };
    }
    if (command === "question") {
      opts.onDiagnostic?.("Question execution failed; inspect Ask accounting.");
      return finish(
        opts,
        commentId,
        command,
        claimToken,
        "failed",
        "Question failed; ask again in a new comment.",
      );
    }
    return finish(opts, commentId, command, claimToken, "failed", commandError(error));
  } finally {
    clearInterval(heartbeat);
  }
}

async function fixPrompt(opts: CommandExecutorOptions): Promise<string> {
  const threads = await opts.vcs.listThreads(opts.ref);
  if (threads.status !== "ok") throw new Error("review threads unavailable");
  const findings = selectOpenThreadFindings(
    opts.state.listOpenFindings(opts.ref.repo, opts.ref.number),
    threads.threads,
  ).sort(compareFindings);
  if (!findings.length) return "No open revu findings.";
  const wrap = (prompt: string): string => {
    let longest = 2;
    for (const match of prompt.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
    const fence = "`".repeat(longest + 1);
    return `${fence}text\n${prompt}\n${fence}`;
  };
  for (let included = findings.length; included > 0; included--) {
    const prompt = renderFixPrompt({
      repo: opts.ref.repo,
      base: opts.ref.base_sha,
      head: opts.ref.head_sha,
      findings: findings.slice(0, included),
    });
    const omitted = findings.length - included;
    const reply = wrap(
      `${prompt}${omitted ? `\n\n[revu: ${omitted} findings omitted to fit GitHub; inspect the original review comments.]` : ""}`,
    );
    if (Buffer.byteLength(reply, "utf8") <= GITHUB_COMMENT_BODY_LIMIT - 256) return reply;
  }
  return "Fix prompt omitted: no complete finding fits the GitHub comment limit. Inspect the original review comments.";
}

function renderFixResult(result: FixCommandResult): string {
  const reply =
    result.status === "completed" && result.branch && result.commit_sha
      ? `Fix published on branch ${result.branch} at commit ${result.commit_sha}.`
      : result.reply;
  return result.cost_usd === undefined
    ? reply
    : `${reply}\n\nCost: ${result.cost_complete ? "" : "≥ "}$${formatFixCost(result.cost_usd)}`;
}

function formatFixCost(cost: number): string {
  return cost > 0 && cost < 0.01
    ? cost.toFixed(Math.max(2, 1 - Math.floor(Math.log10(cost))))
    : cost.toFixed(2);
}

async function finish(
  opts: CommandExecutorOptions & { recoveryOwner?: string },
  commentId: string,
  command: RevuCommand,
  claimToken: string | null,
  status: CommandStatus,
  result: string,
  runId?: string,
  reviewRan = false,
  postedReview = false,
): Promise<CommandExecutorResult> {
  if (opts.ownsCommand && !opts.ownsCommand()) return { reviewRan, command, dispatch: "lost" };
  const reply = postedReview ? undefined : markedCommandReply(result || "Command completed.", commentId);
  const finished = opts.state.finishPrCommand({
    repo: opts.ref.repo,
    pr: opts.ref.number,
    comment_id: commentId,
    status,
    claim_token: claimToken,
    at: new Date((opts.now ?? Date.now)()).toISOString(),
    ...(opts.recoveryOwner ? { recovery_owner: opts.recoveryOwner } : {}),
    result: Buffer.byteLength(result) <= 60_000 ? result : "Command completed; see reply.",
    reply_kind: postedReview ? "review" : "text",
    ...(reply ? { reply } : {}),
    ...(runId ? { run_id: runId } : {}),
  });
  if (!finished) {
    const winner = opts.state.getPrCommand({
      repo: opts.ref.repo,
      pr: opts.ref.number,
      comment_id: commentId,
    });
    if (winner?.claim_token !== claimToken) return { reviewRan, command, dispatch: "lost" };
    throw new Error("Command completion CAS rejected; reread receipt ownership before delivery");
  }
  if (postedReview)
    opts.state.markPrCommandReplyPosted({
      repo: opts.ref.repo,
      pr: opts.ref.number,
      comment_id: commentId,
      reply_kind: "review",
      at: new Date((opts.now ?? Date.now)()).toISOString(),
    });
  // Recovery releases the effect lease before the terminal delivery lane takes it.
  if (!opts.recoveryOwner) await deliverCommand(opts, commentId);
  return { reviewRan, command, status };
}

/** Delivery-only maintenance, shared by poll and the all-PR webhook heartbeat. */
export async function recoverCommandDelivery(opts: CommandExecutorOptions): Promise<void> {
  if (!opts.post || opts.dryRun || (opts.ownsCommand && !opts.ownsCommand())) return;
  await recoverCommandEyes(opts, opts.ownsCommand ?? (() => true));
  if (opts.ownsCommand && !opts.ownsCommand()) return;
  await interruptClaimed(opts);
  if (opts.ownsCommand && !opts.ownsCommand()) return;
  await deliverPending(opts);
}

async function interruptClaimed(input: CommandExecutorOptions): Promise<void> {
  const timestamp = () => new Date((input.now ?? Date.now)()).toISOString();
  const staleBefore = new Date((input.now ?? Date.now)() - COMMAND_LEASE_MS).toISOString();
  for (const receipt of input.state.listClaimedPrCommands(
    input.ref.repo,
    input.ref.number,
    staleBefore,
  ) as Receipt[]) {
    if (input.ownsCommand && !input.ownsCommand()) return;
    const lease = {
      repo: input.ref.repo,
      pr: input.ref.number,
      comment_id: receipt.comment_id,
      owner: randomUUID(),
    };
    if (!input.state.acquireCommandEffects({ ...lease, at: timestamp() })) continue;
    const owns = leaseOwnership(
      () => (input.ownsCommand?.() ?? true) && input.state.renewCommandEffects({ ...lease, at: timestamp() }),
      (error) => input.onDiagnostic?.(`recovery lease lost: ${String(error ?? "renewal rejected")}`),
    );
    const opts = { ...input, ownsCommand: owns, recoveryOwner: lease.owner };
    const heartbeat = setInterval(owns, COMMAND_HEARTBEAT_MS);
    heartbeat.unref?.();
    try {
      if (!owns()) return;
      if (receipt.command === "fix" && receipt.claim_token) {
        let publication: { branch: string; commit: string } | null;
        try {
          publication = await fixPublication(opts, receipt.comment_id, receipt.claim_token);
        } catch {
          if (!owns()) return;
          if (retryableFixRef(receipt.claimed_at)) {
            opts.onDiagnostic?.("fix publication ref unavailable; claim retained");
          } else {
            await finish(
              opts,
              receipt.comment_id,
              receipt.command,
              receipt.claim_token,
              "failed",
              "Fix publication evidence unavailable after 24h; inspect the recorded branch/commit before retrying.",
            );
          }
          continue;
        }
        if (!owns()) return;
        if (publication) {
          if (!opts.vcs.createRef) {
            if (retryableFixRef(receipt.claimed_at)) {
              opts.onDiagnostic?.("fix publication ref unavailable; claim retained");
            } else {
              await finish(
                opts,
                receipt.comment_id,
                receipt.command,
                receipt.claim_token,
                "failed",
                "Fix publication could not be completed.",
              );
            }
            continue;
          }
          const prior = opts.state.getCommandEffect({ ...lease, effect: "fix-ref" });
          if (
            prior &&
            (prior.stuck_at || Date.parse(timestamp()) - Date.parse(prior.started_at) >= FIX_REF_RETRY_MS)
          ) {
            await finish(
              opts,
              receipt.comment_id,
              receipt.command,
              receipt.claim_token,
              "failed",
              "Fix publication could not be completed.",
            );
            continue;
          }
          try {
            if (
              !owns() ||
              !opts.state.preparePrCommandFixRecovery({
                ...lease,
                claim_token: receipt.claim_token,
                branch: publication.branch,
                commit: publication.commit,
                at: timestamp(),
                staleBefore,
              })
            )
              continue;
            if (!owns()) return;
            const dispatch = {
              ...lease,
              kind: "fix-ref" as const,
              identity: {
                attempts: (prior?.attempts ?? 0) + 1,
                claim_token: receipt.claim_token as string,
                branch: publication.branch,
                commit: publication.commit,
                staleBefore,
              },
            };
            const createRef = opts.vcs.createRef.bind(opts.vcs);
            const ref = await effectWrite(
              () =>
                createRef(opts.ref.repo, publication.branch, publication.commit, {
                  beforeWrite: effectWriteFence(owns, () =>
                    opts.state.prepareEffectDispatch({ ...dispatch, owns, at: timestamp() }),
                  ),
                }),
              () => opts.state.settleEffectNotDispatched({ ...dispatch, at: timestamp() }),
            );
            if (!owns()) return;
            if (
              (ref.status === "created" || ref.status === "exists") &&
              typeof ref.sha === "string" &&
              ref.sha.toLowerCase() === publication.commit.toLowerCase()
            ) {
              await finish(
                opts,
                receipt.comment_id,
                receipt.command,
                receipt.claim_token,
                "completed",
                `Fix published on branch ${publication.branch} at commit ${publication.commit}.`,
              );
            } else {
              await finish(
                opts,
                receipt.comment_id,
                receipt.command,
                receipt.claim_token,
                "failed",
                "Fix publication ref conflict.",
              );
            }
          } catch (error) {
            if (isRefConflictError(error)) {
              await finish(
                opts,
                receipt.comment_id,
                receipt.command,
                receipt.claim_token,
                "failed",
                "Fix publication ref conflict.",
              );
            } else if (retryableFixRef(receipt.claimed_at)) {
              opts.onDiagnostic?.("fix publication ref unavailable; claim retained");
            } else {
              await finish(
                opts,
                receipt.comment_id,
                receipt.command,
                receipt.claim_token,
                "failed",
                "Fix publication could not be completed.",
              );
            }
          }
          continue;
        }
      }
      await finish(
        opts,
        receipt.comment_id,
        receipt.command,
        receipt.claim_token,
        "failed",
        "Command interrupted.",
      );
    } finally {
      clearInterval(heartbeat);
      input.state.releaseCommandEffects(lease);
    }
  }
}

function fixPublication(opts: CommandExecutorOptions, commentId: string, claimToken: string) {
  return opts.state.getPrCommandFixPublication({
    repo: opts.ref.repo,
    pr: opts.ref.number,
    comment_id: commentId,
    claim_token: claimToken,
  });
}

function retryableFixRef(claimedAt: string | null): boolean {
  const claimed = Date.parse(claimedAt ?? "");
  return Number.isFinite(claimed) && claimed >= Date.now() - FIX_REF_RETRY_MS;
}

async function deliverPending(opts: CommandExecutorOptions): Promise<void> {
  for (const receipt of opts.state.listPendingPrCommands(
    opts.ref.repo,
    opts.ref.number,
    new Date((opts.now ?? Date.now)()).toISOString(),
  ) as Receipt[]) {
    await deliverCommand(opts, receipt.comment_id);
  }
}

function commandError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.trim() || "Command failed.";
}

function canonicalTime(value: string): string {
  const time = new Date(value);
  if (!Number.isFinite(time.getTime())) throw new Error("invalid issue comment timestamp");
  return time.toISOString();
}

function canonicalId(value: string): string {
  if (!NUMERIC_ID.test(value)) throw new Error("invalid issue comment ID");
  return BigInt(value).toString();
}

function compareCursor(a: Cursor, b: Cursor): number {
  return a.since.localeCompare(b.since) || compareIds(a.id, b.id);
}

function compareIds(a: string, b: string): number {
  return a.length - b.length || a.localeCompare(b);
}

function numericCommentId(id: string): bigint | undefined {
  return NUMERIC_ID.test(id) ? BigInt(id) : undefined;
}

function latestCommentCursor(comments: IssueComment[], onDiagnostic?: (message: string) => void): Cursor {
  let latest: Cursor = { since: "1970-01-01T00:00:00.000Z", id: "0" };
  for (const comment of comments) {
    const id = numericCommentId(comment.id);
    if (id === undefined) onDiagnostic?.(`invalid issue comment ID: ${comment.id}`);
    else {
      const cursor = { since: canonicalTime(comment.updated_at), id: id.toString() };
      if (compareCursor(cursor, latest) > 0) latest = cursor;
    }
  }
  return latest;
}

function highestCommentId(comments: IssueComment[], onDiagnostic?: (message: string) => void): string {
  let highest = 0n;
  for (const comment of comments) {
    const id = numericCommentId(comment.id);
    if (id === undefined) onDiagnostic?.(`invalid issue comment ID: ${comment.id}`);
    else if (id > highest) highest = id;
  }
  return highest.toString();
}
