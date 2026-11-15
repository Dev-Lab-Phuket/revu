import { VcsWriteNotDispatched } from "../vcs/provider.ts";
import type {
  WebhookClaimFence,
  WebhookDelivery,
  WebhookDeliveryStatus,
  WebhookRetryPhase,
} from "./types.ts";

export function webhookClaimFence(delivery: WebhookClaimFence | null): WebhookClaimFence {
  if (!delivery) throw new Error("Webhook claim is missing");
  return { claim_generation: delivery.claim_generation, claim_lane: delivery.claim_lane };
}

/** §48.9: callback identity survives owner reuse, phase changes and attempt resets. */
export function matchesWebhookClaim(delivery: WebhookDelivery, fence: WebhookClaimFence): boolean {
  return delivery.claim_generation === fence.claim_generation && delivery.claim_lane === fence.claim_lane;
}

/** §48.9 is a composite machine: queue completion never implies effect completion. */
export type ReceiptStatus = "claimed" | "pending" | "completed" | "refused" | "failed" | null | undefined;
export const DELIVERY_WINDOW_MS = 24 * 60 * 60_000;

/** §48.9 lease overlay: rejection or uncertainty permanently fences this callback.
 * Keep intents/due times for a successor; even diagnostics must not escape a timer. */
export function leaseOwnership(check: () => boolean, onLost?: (error?: unknown) => void) {
  let lost = false;
  const current = () => {
    if (lost) return false;
    let error: unknown;
    try {
      if (check()) return true;
    } catch (failure) {
      error = failure;
    }
    lost = true;
    try {
      onLost?.(error);
    } catch {
      // Reporting cannot restore ownership or turn lease loss into an uncaught timer error.
    }
    return false;
  };
  return current;
}
export class EffectDispatchRejectedError extends Error {
  constructor() {
    super("Command effect ineligible before transport dispatch");
  }
}

/** §48.9: transports invoke this after auth preparation, immediately before sending.
 * Durable effects supply StateDb's atomic ownership/eligibility/retry refresh CAS;
 * X writes retain their non-replayable execution fence. */
export function commandWriteFence(owns: () => boolean): () => void {
  return () => {
    if (!owns()) throw new Error("Command write ownership lost before transport dispatch");
  };
}

export function effectWriteFence(owns: () => boolean, prepare: () => boolean): () => void {
  return () => {
    commandWriteFence(owns)();
    if (!prepare()) throw new EffectDispatchRejectedError();
  };
}

/** §48.9 transport outcome policy: no-write settles only the captured intent;
 * an unclassified/post-spawn failure retains ambiguity for reconciliation. */
export const EFFECT_WRITE_FAILURE_TABLE = {
  "not-dispatched": { settle: true, retry: "persisted-D-or-successor" },
  "possibly-dispatched": { settle: false, retry: "reconcile" },
} as const;

export async function effectWrite<T extends () => Promise<unknown>>(
  work: T,
  settleNoWrite: () => void,
): Promise<Awaited<ReturnType<T>>> {
  try {
    return (await work()) as Awaited<ReturnType<T>>;
  } catch (error) {
    const policy =
      EFFECT_WRITE_FAILURE_TABLE[
        error instanceof VcsWriteNotDispatched ? "not-dispatched" : "possibly-dispatched"
      ];
    if (policy.settle) {
      settleNoWrite();
      // Eligibility rejection was already settled atomically by dispatch CAS.
      if ((error as VcsWriteNotDispatched).cause instanceof EffectDispatchRejectedError)
        throw (error as VcsWriteNotDispatched).cause;
      throw error;
    }
    throw error;
  }
}

export const COMMAND_START_FAILURE =
  "Could not start within 24h (review capacity/admission unavailable). Comment `@revu review` again.";

/** X gates first dispatch from its own creation/evidence, never finished W history. */
export function commandDispatchExpired(
  command: Pick<WebhookDelivery, "created_at" | "dispatched_at">,
  at: string,
): boolean {
  return !command.dispatched_at && Date.parse(at) - Date.parse(command.created_at) >= DELIVERY_WINDOW_MS;
}

/** Intake age ends at acknowledgement; the fixed deadline gates first dispatch. */
export function commandStartExpired(
  delivery: Pick<WebhookDelivery, "created_at" | "acknowledged_at" | "dispatched_at">,
  at: string,
): boolean {
  return !!delivery.acknowledged_at && commandDispatchExpired(delivery, at);
}
export const isTerminalReceipt = (status: ReceiptStatus) =>
  status === "completed" || status === "refused" || status === "failed";
export const isSilentRetirement = (status: WebhookDeliveryStatus) =>
  status === "cancelled" || status === "untrusted" || status === "expired";

export function retryDelay(policy: "A" | "E" | "D", attempt: number): number {
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw new Error("invalid retry attempt");
  const delays = policy === "D" ? [60_000, 300_000, 900_000] : [30_000, 120_000, 600_000, 1_800_000];
  return delays[attempt - 1] ?? 3_600_000;
}

/** G/L/S effects persist this attempt and its successor due time before any I/O.
 * X execution effects instead use the monotonic, non-replayable dispatch boundary. */
export function effectRetryIntent(prior: { attempts: number; started_at: string }, at: string) {
  const attempts = prior.attempts + 1;
  const expired = Date.parse(at) - Date.parse(prior.started_at) >= DELIVERY_WINDOW_MS;
  return {
    attempts,
    next_at: expired ? null : new Date(Date.parse(at) + retryDelay("D", attempts)).toISOString(),
    stuck_at: expired ? at : null,
  };
}

export function isExecutionRetryPhase(phase: WebhookRetryPhase | null): boolean {
  return phase === "execution" || phase === "metadata";
}

export function commandStartFailure(phase: WebhookRetryPhase | null): string {
  return phase === "metadata" ? WEBHOOK_DEFERRAL_TABLE.metadata.failure : COMMAND_START_FAILURE;
}

/** §48.9: public deferral reasons describe retry ownership, never diagnostics. */
export const WEBHOOK_DEFERRAL_TABLE = {
  authorization: { reason: "authorization_retry", policy: "E" },
  execution: { reason: "execution_retry", policy: "E" },
  metadata: {
    reason: "pr_metadata_retry",
    policy: "E",
    code: "PR_METADATA_UNAVAILABLE",
    failure: "Could not start within 24h (PR metadata unavailable). Comment `@revu review` again.",
  },
  cleanup: { reason: "cleanup_retry", policy: "D" },
} as const;

export function webhookDeferredReason(
  delivery: Pick<WebhookDelivery, "acknowledged_at" | "dispatched_at" | "retry_phase">,
): (typeof WEBHOOK_DEFERRAL_TABLE)[WebhookRetryPhase]["reason"] {
  const phase = delivery.retry_phase ?? classifyWebhookResume(delivery, null).phase;
  return WEBHOOK_DEFERRAL_TABLE[phase].reason;
}

export function classifyWebhookResume(
  delivery: Pick<WebhookDelivery, "acknowledged_at" | "dispatched_at" | "retry_phase">,
  receiptStatus: ReceiptStatus,
): { status: "deferred"; phase: WebhookRetryPhase } {
  return {
    status: "deferred",
    phase: !delivery.acknowledged_at
      ? "authorization"
      : delivery.retry_phase === "cleanup" || delivery.dispatched_at || isTerminalReceipt(receiptStatus)
        ? "cleanup"
        : delivery.retry_phase === "metadata"
          ? "metadata"
          : "execution",
  };
}

/** §48.9: dispatch evidence applies to every command; spend arbitration only to reviews. */
export const COMMAND_SPEND_TABLE = {
  review: true,
  ultrareview: true,
  ignore: false,
  fix: false,
  question: false,
} as const;

export function isSpendCandidate(command: string): boolean {
  return COMMAND_SPEND_TABLE[command as keyof typeof COMMAND_SPEND_TABLE] === true;
}

/** §48.9: one live-work definition for elections, admission and recovery scans.
 * SQL and in-memory gates derive from the same states and authority columns. */
export const LIVE_WORK_TABLE = {
  receipt: { statuses: ["claimed"], absent: ["stuck_at", "retirement_reason"], present: [] },
  webhook: {
    statuses: ["pending_ack", "queued", "deferred", "running"],
    absent: ["retirement_reason"],
    present: [],
  },
} as const;

type LiveWorkKind = keyof typeof LIVE_WORK_TABLE;
export function isLiveWork(kind: LiveWorkKind, row: object | null): boolean {
  if (!row) return false;
  const values = row as Record<string, unknown>;
  const policy = LIVE_WORK_TABLE[kind];
  return (
    (policy.statuses as readonly unknown[]).includes(values.status) &&
    policy.absent.every((key) => values[key] == null) &&
    policy.present.every((key) => values[key] != null)
  );
}

/** Trusted table/alias only; no repository input is interpolated. */
export function liveWorkSql(kind: LiveWorkKind, alias = ""): string {
  const prefix = alias ? `${alias}.` : "";
  const policy = LIVE_WORK_TABLE[kind];
  return `(${prefix}status IN (${policy.statuses.map((status) => `'${status}'`).join(",")}) AND ${[
    ...policy.absent.map((key) => `${prefix}${key} IS NULL`),
    ...policy.present.map((key) => `${prefix}${key} IS NOT NULL`),
  ].join(" AND ")})`;
}

/** Withdrawal retires execution, not its evidence; replies are permanently dropped.
 * Explicit terminal retry may re-arm existing S cleanup, never execution or posts. */
export const CONFIGURATION_WITHDRAWAL_TABLE = {
  pending: "failed",
  claimed: "failed",
  completed: "completed",
  refused: "refused",
  failed: "failed",
} as const;

export function withdrawReceipt(
  status: keyof typeof CONFIGURATION_WITHDRAWAL_TABLE,
  committedBlocker: string | null = null,
) {
  return {
    status:
      !isTerminalReceipt(status) && committedBlocker
        ? ("refused" as const)
        : CONFIGURATION_WITHDRAWAL_TABLE[status],
    retirement_reason: "unconfigured" as const,
  };
}

export interface SpendCandidate {
  comment_id: string;
  created_at: string;
  running: number;
  dispatched: number;
  spend_blocked_by: string | null;
  committed: number;
}

/** §48.9: dispatch commits an existing provisional election independently of ack.
 * A committed loser stays excluded after its winner leaves the active candidates. */
export function committedSpendBlocker(
  candidate: Pick<SpendCandidate, "spend_blocked_by" | "committed">,
): string | null {
  return candidate.committed ? candidate.spend_blocked_by : null;
}

/** §48.9 ordering: queued blockers expire, running winners cannot be preempted,
 * and only dispatch makes their arbitration survive terminal completion. */
export function spendWinner(candidates: SpendCandidate[]): (SpendCandidate & { started: number }) | null {
  const eligible = candidates.filter((c) => !committedSpendBlocker(c));
  const active = new Map(eligible.map((c) => [c.comment_id, c]));
  const winners = eligible
    .filter((c) => {
      const blocker = c.spend_blocked_by ? active.get(c.spend_blocked_by) : undefined;
      // A running callback may be a loser claimed solely to deliver a refusal.
      // Queue-only evidence never overrides source order once both are unstarted.
      return !blocker || !(c.running || c.dispatched || blocker.running || blocker.dispatched);
    })
    .map((c) => ({ ...c, started: Number(!!c.running || !!c.dispatched) }));
  winners.sort(
    (a, b) =>
      b.started - a.started ||
      a.created_at.localeCompare(b.created_at) ||
      (BigInt(a.comment_id) < BigInt(b.comment_id)
        ? -1
        : BigInt(a.comment_id) > BigInt(b.comment_id)
          ? 1
          : 0),
  );
  return winners[0] ?? null;
}

export type DispatchEffect = "runner" | "review-post" | "prompt-publication";

/** §48.9: execution leases are independent of spend arbitration, including model-free fixes. */
export const COMMAND_EXECUTION_LEASE_TABLE = {
  review: true,
  ultrareview: true,
  fix: true,
  ignore: false,
  question: false,
} as const;

/** X admission is not ownership: every continuation must still own its leases.
 * Review preparation (including summary lookup/validation) is not dispatch:
 * only transport beforeWrite may commit its first X effect, after auth awaits. */
export const EXECUTION_BOUNDARY_TABLE = {
  runner: { ownership: "every-call", dispatch: "once", budget: "every-call", boundary: "runner-call" },
  "review-post": {
    ownership: "every-call",
    dispatch: "once",
    budget: "first-dispatch",
    boundary: "transport-beforeWrite",
  },
  "prompt-publication": {
    ownership: "every-call",
    dispatch: "once",
    budget: "none",
    boundary: "success-intent",
  },
} as const satisfies Record<
  DispatchEffect,
  { ownership: "every-call"; dispatch: "once"; budget: string; boundary: string }
>;

export function executionBudgetRequired(effect: DispatchEffect, dispatched: boolean): boolean {
  const policy = EXECUTION_BOUNDARY_TABLE[effect].budget;
  return policy === "every-call" || (policy === "first-dispatch" && !dispatched);
}

/** Live admission precedes the first X dispatch CAS, never a durable reservation.
 * Only an actual subscription model route may bypass exhausted dollar spend;
 * model-free review publication has no such route. Incomplete ledgers fail closed. */
export function dispatchBudgetAvailable(
  spend: { cost_usd: number; cost_complete: boolean },
  limit: number,
  billing?: string,
): boolean {
  return spend.cost_complete && (spend.cost_usd < limit || billing === "subscription");
}

/** §48.9: dispatch CAS/spend commit and prepared-head attempt recording share one transaction.
 * Preparation and rejected fences never suppress a subsequent automatic poll.
 * Receipt target_head is an earlier authorization snapshot, not review input. */
export const DISPATCH_ATTEMPT_TABLE = {
  review: true,
  ultrareview: true,
  fix: false,
  ignore: false,
  question: false,
} as const;

export function recordsReviewAttempt(command: string): boolean {
  return DISPATCH_ATTEMPT_TABLE[command as keyof typeof DISPATCH_ATTEMPT_TABLE] === true;
}

/** Fail closed rather than substitute an earlier receipt/acknowledgement head. */
export function dispatchAttemptHead(command: string, preparedHead?: string): string {
  if (!recordsReviewAttempt(command) || !preparedHead || !/^[0-9a-f]{40}$/i.test(preparedHead))
    throw new Error("Review dispatch requires the prepared head SHA");
  return preparedHead;
}

/** Successful model-free results whose publication is the first X effect.
 * Already-dispatched execution keeps its original boundary; terminal L only delivers. */
export const COMMAND_PUBLICATION_TABLE = {
  review: null,
  ultrareview: null,
  ignore: null,
  fix: "prompt-publication",
  question: null,
} as const;

/** §48.9: only a durable prefix may become the polling watermark.
 * Receipt evidence is durable; loss/deferral is not, even if a claim once existed. */
export const POLL_CURSOR_TABLE = {
  cutoff: "advance",
  "not-command": "advance",
  refused: "advance",
  receipt: "advance",
  inert: "keep",
  lost: "keep",
  aborted: "keep",
  deferred: "keep",
  "not-due": "keep",
  "lookup-failed": "keep",
} as const;

export type PollCommentOutcome<Result> = {
  [Kind in keyof typeof POLL_CURSOR_TABLE]: {
    kind: Kind;
    cursor: (typeof POLL_CURSOR_TABLE)[Kind];
    result: Result;
  };
}[keyof typeof POLL_CURSOR_TABLE];

export function pollCommentOutcome<Result, Kind extends keyof typeof POLL_CURSOR_TABLE>(
  kind: Kind,
  result: Result,
): PollCommentOutcome<Result> {
  return { kind, cursor: POLL_CURSOR_TABLE[kind], result } as PollCommentOutcome<Result>;
}

type PollDispatchPolicy = "dispatch" | "release" | "receipt" | "not-due";

/** §48.9: finished webhook history never transitions for independent poll execution. */
export const POLL_DISPATCH_TABLE: Record<WebhookDeliveryStatus, PollDispatchPolicy> = {
  observed: "receipt",
  pending_ack: "release",
  queued: "dispatch",
  running: "release",
  done: "receipt",
  deferred: "dispatch",
  untrusted: "receipt",
  cancelled: "receipt",
  superseded: "receipt",
  expired: "receipt",
};

type ReceiptEvidence = {
  execution_lane?: "poll" | "webhook" | null;
  webhook_delivery_id?: string | null;
  webhook_claim_generation?: number | null;
  status: ReceiptStatus;
  retirement_reason?: "unconfigured" | null;
  claim_token?: string | null;
  reply_posted_at?: string | null;
  dispatched_at?: string | null;
  fix_branch?: string | null;
  fix_commit?: string | null;
};
type WebhookEvidence = Pick<WebhookDelivery, "status"> &
  Partial<
    Pick<
      WebhookDelivery,
      | "command_claim_token"
      | "dispatched_at"
      | "delivery_id"
      | "claim_generation"
      | "claim_lane"
      | "retirement_reason"
    >
  >;

/** §48.9: only W bound to C's execution may supply receipt evidence.
 * Token binding is written under the execution generation CAS; dispatch retains
 * that association after terminal C clears its token. Late unbound W belongs to
 * acknowledgement, which supersedes it without touching C or its effects. */
export function participatingWebhook<T extends WebhookEvidence>(
  delivery: T | null,
  receipt: ReceiptEvidence | null,
): T | null {
  if (delivery?.retirement_reason === "unconfigured") return delivery;
  if (!delivery || !receipt) return delivery;
  if (receipt.execution_lane === "poll") return null;
  if (
    receipt.execution_lane === "webhook" &&
    (delivery.delivery_id !== receipt.webhook_delivery_id ||
      delivery.claim_generation !== receipt.webhook_claim_generation ||
      delivery.claim_lane !== "execution")
  )
    return null;
  if (POLL_DISPATCH_TABLE[delivery.status] === "receipt") return null;
  return (receipt.claim_token && delivery.command_claim_token === receipt.claim_token) ||
    (delivery.command_claim_token &&
      receipt.dispatched_at &&
      delivery.dispatched_at === receipt.dispatched_at)
    ? delivery
    : null;
}

/** §48.9: dispatch is evidence, not continuing execution authority. Withdrawal
 * overrides delegation/receipt precedence; stuck receipt-only work is fenced too.
 * Ordinary finished W history must not revoke an independently authorized poll C. */
export function commandExecutionAllowed(
  receipt: {
    status: ReceiptStatus;
    stuck_at?: string | null;
    claim_token?: string | null;
    retirement_reason?: "unconfigured" | null;
  } | null,
  delivery: WebhookEvidence | null,
): boolean {
  return (
    isLiveWork("receipt", receipt) && !!receipt?.claim_token && delivery?.retirement_reason !== "unconfigured"
  );
}

/** §48.9 comment-key selection, before applying per-receipt participation.
 * R is shared by the key: cleanup-phase retirement is its durable S owner.
 * Live work wins over retirement; receipt creation transfers effects to G/L.
 * Admission additionally considers every raw live owner, even an unbound one. */
export function selectCommandWebhook(
  deliveries: readonly WebhookDelivery[],
  receipt: ReceiptEvidence | null,
  eyesPending: boolean,
  reader: "effects" | "admission" = "effects",
  at: string = new Date().toISOString(),
): WebhookDelivery | null {
  const rows = [...deliveries].sort((a, b) =>
    a.received_at < b.received_at
      ? -1
      : a.received_at > b.received_at
        ? 1
        : a.delivery_id < b.delivery_id
          ? -1
          : a.delivery_id > b.delivery_id
            ? 1
            : 0,
  );
  const withdrawn = rows.find((row) => row.retirement_reason === "unconfigured");
  if (withdrawn) return withdrawn;
  const live = rows.filter((row) => isLiveWork("webhook", row));
  if (reader === "admission") {
    const blocking = live.find((row) => !pollClaimAllowed(row, at));
    if (blocking) return blocking;
  }
  return (
    live.find((row) => participatingWebhook(row, receipt)) ??
    live[0] ??
    (!receipt && eyesPending
      ? (rows.find((row) => isSilentRetirement(row.status) && row.retry_phase === "cleanup") ??
        rows.find((row) => isSilentRetirement(row.status)))
      : null) ??
    rows[0] ??
    null
  );
}

/** Poll claim admission and first dispatch share queue ownership and retry deadlines. */
export function pollClaimAllowed(d: WebhookDelivery | null, at: string): boolean {
  const policy = pollDispatchPolicy(d, at);
  return policy === "dispatch" || policy === "receipt";
}

/** §48.9: every poll dispatch deferral releases its undispatched receipt.
 * W retains the retry owner/due time; no dormant claimed C may masquerade as
 * durable handling or become a stale interruption. Bound webhook claims are
 * owned callbacks, not poll dispatch deferrals. */
export const POLL_DISPATCH_DEFERRAL_TABLE = {
  release: "released",
  "not-due": "released",
} as const;

export function pollDispatchDeferral(policy: PollDispatchPolicy): "released" | null {
  return policy === "release" || policy === "not-due" ? POLL_DISPATCH_DEFERRAL_TABLE[policy] : null;
}

/** Admission never mutates C; first-dispatch deferral releases it atomically. */
export function pollDispatchPolicy(d: WebhookDelivery | null, at: string): PollDispatchPolicy {
  if (d?.retirement_reason === "unconfigured") return "release";
  if (!d) return "dispatch";
  if (!isLiveWork("webhook", d)) return "receipt";
  if (d.worker_owner) return "release";
  const policy = POLL_DISPATCH_TABLE[d.status];
  if (policy === "dispatch" && (!d.acknowledged_at || !isExecutionRetryPhase(d.retry_phase)))
    return "release";
  if (d.status === "deferred" && d.next_attempt_at && Date.parse(d.next_attempt_at) > Date.parse(at))
    return "not-due";
  return policy;
}
export class CommandDispatchDeferredError extends Error {
  constructor() {
    super("Command dispatch deferred to webhook ownership");
  }
}

export type QueueEvent =
  | { type: "claim"; lane: "ack" | "execution"; configured?: boolean }
  | { type: "unconfigure" }
  | { type: "authorized" }
  | { type: "duplicate" }
  | { type: "retire"; status: "cancelled" | "untrusted" | "expired" }
  | { type: "defer"; phase?: WebhookRetryPhase; permissionAttempt?: number }
  | { type: "finished" }
  | { type: "settle" }
  | { type: "dispatch"; effect?: DispatchEffect; lane?: "poll" };
/** Receipt heartbeat never transfers execution ownership between lanes.
 * A legacy/unknown binding is recovered by receipt stale-claim policy, not W. */
export const WEBHOOK_RECEIPT_SETTLEMENT_TABLE = {
  poll: "none",
  webhook: "same-execution-generation",
} as const;

export function ownsWebhookReceipt(delivery: WebhookDelivery, receipt: ReceiptEvidence | null): boolean {
  return (
    !!receipt &&
    receipt.execution_lane != null &&
    WEBHOOK_RECEIPT_SETTLEMENT_TABLE[receipt.execution_lane] === "same-execution-generation" &&
    delivery.status === "running" &&
    delivery.claim_lane === "execution" &&
    receipt.webhook_delivery_id === delivery.delivery_id &&
    receipt.webhook_claim_generation === delivery.claim_generation &&
    !!receipt.claim_token &&
    receipt.claim_token === delivery.command_claim_token
  );
}

export interface QueueSnapshot {
  delivery: WebhookDelivery;
  receipt?: ReceiptEvidence | null;
  receiptStatus?: ReceiptStatus;
  eyesPending?: boolean;
}
export interface QueueTransition extends WebhookClaimFence {
  status: WebhookDeliveryStatus;
  retirement_reason?: "unconfigured" | null;
  phase: WebhookRetryPhase | null;
  next_attempt_at: string | null;
  acknowledged_at: string | null;
  dispatched_at: string | null;
  attempts: number;
  error?: string;
  claim: "release" | "fail" | "none";
  effect: "reads" | "eyes-add" | "delivery" | "eyes-delete" | DispatchEffect | "none";
}

/** Pure queue policy. StateDb owns fencing, SQL and atomic claim settlement. */
export function transitionDelivery(snapshot: QueueSnapshot, event: QueueEvent, at: string): QueueTransition {
  const { delivery: d, receiptStatus, eyesPending } = snapshot;
  const next: QueueTransition = {
    status: d.status,
    retirement_reason: d.retirement_reason ?? null,
    phase: d.retry_phase,
    next_attempt_at: null,
    acknowledged_at: d.acknowledged_at,
    dispatched_at: d.dispatched_at,
    attempts: d.attempts,
    claim_generation: d.claim_generation,
    claim_lane: d.claim_lane,
    claim: "none",
    effect: "none",
  };
  if (d.status === "observed") throw new Error("Observed deliveries are permanently non-executable");
  const setPhase = (phase: WebhookRetryPhase) => {
    if (next.phase !== phase) next.attempts = 0;
    next.phase = phase;
    if (phase === "metadata") next.error = WEBHOOK_DEFERRAL_TABLE.metadata.code;
  };
  const defer = (phase: WebhookRetryPhase) => {
    next.status = "deferred";
    setPhase(phase);
    next.attempts = Math.max(1, next.attempts);
    next.next_attempt_at = new Date(
      Date.parse(at) + retryDelay(WEBHOOK_DEFERRAL_TABLE[phase].policy, next.attempts),
    ).toISOString();
  };
  switch (event.type) {
    case "unconfigure":
      // Configuration withdrawal ends queue acceptance, even with receipt evidence.
      // It grants S cleanup only, never L/F publication or execution replay.
      next.status = "cancelled";
      next.retirement_reason = "unconfigured";
      next.phase = eyesPending ? "cleanup" : null;
      next.effect = eyesPending ? "eyes-delete" : "none";
      break;
    case "claim": {
      if (event.configured === false) return transitionDelivery(snapshot, { type: "unconfigure" }, at);
      const ack = event.lane === "ack";
      const eligible = ack
        ? d.status === "pending_ack" ||
          (d.status === "deferred" && (!d.retry_phase || d.retry_phase === "authorization"))
        : !!d.acknowledged_at &&
          (d.status === "queued" || (d.status === "deferred" && d.retry_phase !== "authorization"));
      if (!eligible || (d.next_attempt_at && d.next_attempt_at > at))
        throw new Error("Delivery is not due in this lane");
      next.status = "running";
      setPhase(d.retry_phase ?? (ack ? "authorization" : "execution"));
      next.attempts++;
      next.claim_generation++;
      next.claim_lane = event.lane;
      next.effect = LIVE_PR_READ_TABLE[compositePhase(d, receiptStatus ? { status: receiptStatus } : null)]
        ? "reads"
        : "delivery";
      break;
    }
    case "authorized":
      if (d.status !== "running" || d.acknowledged_at || d.dispatched_at)
        throw new Error("Invalid acknowledgement");
      next.status = "queued";
      setPhase("execution");
      next.acknowledged_at = at;
      next.effect = "eyes-add";
      break;
    case "retire":
      // §48.9: acknowledgement delegates an existing C before any retirement guard.
      // Polling may create C during live reads, so StateDb must decide from its CAS snapshot.
      if (d.status === "running" && !d.acknowledged_at && !d.dispatched_at && receiptStatus) {
        next.status = "superseded";
        break;
      }
      if (d.dispatched_at || receiptStatus)
        throw new Error("Cannot silently retire owned/finished command execution");
      next.status = event.status;
      if (eyesPending) setPhase("cleanup");
      next.effect = eyesPending ? "eyes-delete" : "none";
      break;
    case "duplicate":
      next.status = "superseded";
      break;
    case "finished":
      if (!isTerminalReceipt(receiptStatus)) throw new Error("Completion requires a terminal receipt");
      next.status = "done";
      next.effect = "delivery";
      break;
    case "defer": {
      // No new eligibility evidence (read failure/abort): preserve the composite
      // resume classification inside the same CAS snapshot, not a callback literal.
      const phase =
        event.phase === "metadata"
          ? classifyWebhookResume(
              { ...d, retry_phase: d.retry_phase === "cleanup" ? "cleanup" : "metadata" },
              receiptStatus,
            ).phase
          : (event.phase ?? classifyWebhookResume(d, receiptStatus).phase);
      if (d.dispatched_at && phase !== "cleanup") throw new Error("Dispatched execution cannot be replayed");
      if (!d.acknowledged_at && phase !== "authorization") throw new Error("Unacknowledged execution");
      defer(phase);
      if (event.permissionAttempt)
        next.next_attempt_at = new Date(
          Date.parse(at) + retryDelay("A", event.permissionAttempt),
        ).toISOString();
      break;
    }
    case "settle":
      if (d.status !== "running") throw new Error("Only an owned callback can settle");
      next.claim =
        receiptStatus === "claimed" && ownsWebhookReceipt(d, snapshot.receipt ?? null)
          ? d.dispatched_at || snapshot.receipt?.dispatched_at
            ? "fail"
            : "release"
          : "none";
      defer(
        classifyWebhookResume(
          d,
          next.claim === "fail" ? "failed" : next.claim === "release" ? null : receiptStatus,
        ).phase,
      );
      break;
    case "dispatch":
      if (
        (event.lane === "poll"
          ? pollDispatchPolicy(d, at) !== "dispatch" || !!d.dispatched_at
          : d.status !== "running") ||
        !d.acknowledged_at ||
        !isExecutionRetryPhase(d.retry_phase) ||
        receiptStatus !== "claimed"
      )
        throw new Error("Dispatch requires an acknowledged execution claim");
      if (commandStartExpired(d, at)) throw new Error(commandStartFailure(d.retry_phase));
      if (
        !effectPolicy({ phase: compositePhase(d, { status: receiptStatus }) }, event.effect ?? "runner", at)
          .allowed
      )
        throw new Error("Execution effect is not allowed in this phase");
      next.dispatched_at = d.dispatched_at ?? at;
      // Poll owns the callback from this atomic boundary; W can never be claimed again.
      if (event.lane === "poll") next.status = "superseded";
      next.effect = event.effect ?? "runner";
      break;
  }
  return next;
}

export interface ReactionListingEvidence {
  matched: boolean;
  capped: boolean;
}

/** §48.9: existence needs a trusted match; absence/cleanup needs a complete listing. */
export const REACTION_RECONCILIATION_TABLE = {
  "eyes-add": "match-sufficient",
  "ack-add": "match-sufficient",
  "eyes-delete": "complete-required",
} as const;

export function assertReactionReconciliation(
  effect: keyof typeof REACTION_RECONCILIATION_TABLE,
  evidence: ReactionListingEvidence,
): void {
  if (evidence.capped && !(evidence.matched && REACTION_RECONCILIATION_TABLE[effect] === "match-sufficient"))
    throw new Error("Reaction listing reached the 100-item cap; absence is unconfirmed");
}

/** §48.9 cleanup authority is independent of App vs gh authentication. */
export function eyesCleanupPolicy(evidence: { storedId?: string | null; actorLogin?: string | undefined }) {
  if (evidence.actorLogin) return "list";
  if (evidence.storedId) return "stored-id";
  return "unattributed";
}

/** §48.9: per-id deletion authority and whole-cleanup completion are independent.
 * Applies to eyes and any stored terminal-ack cleanup/replacement. */
export const REACTION_DELETION_TABLE = {
  "stored-id": { deleteStored: true, requiresCompleteListing: false },
  "stored-id-and-actor": { deleteStored: true, requiresCompleteListing: true },
  actor: { deleteStored: false, requiresCompleteListing: true },
  unattributed: { deleteStored: false, requiresCompleteListing: true },
} as const;

export function reactionDeletionPolicy(evidence: {
  storedId?: string | null;
  actorLogin?: string | undefined;
}): { deleteStored: boolean; requiresCompleteListing: boolean } {
  return REACTION_DELETION_TABLE[
    evidence.storedId
      ? evidence.actorLogin
        ? "stored-id-and-actor"
        : "stored-id"
      : evidence.actorLogin
        ? "actor"
        : "unattributed"
  ];
}

/** §48.9: retire the durable authority before adopting any discovered id. */
export function reactionDeletionIds(storedId: string | null, discoveredIds: readonly string[]): string[] {
  return [...new Set([...(storedId ? [storedId] : []), ...discoveredIds])];
}

export function assertReactionIdentityTransition(evidence: {
  storedId: string | null;
  deletedId: string | null;
  nextId: string;
}): void {
  if (evidence.storedId && evidence.storedId !== evidence.nextId && evidence.deletedId !== evidence.storedId)
    throw new Error("Stored reaction DELETE authority must be confirmed deleted before replacement");
}

/** Removed requires attributed confirmation that began after POST settlement. */
export function assertEyesCleanupSettled(evidence: {
  unresolvedBefore: boolean;
  unresolvedAfter: boolean;
  listed?: boolean;
  listingRequired?: boolean;
  storedIdDeleted?: boolean;
}): void {
  if (evidence.listingRequired && !evidence.listed)
    throw new Error("Complete reaction discovery is still required after stored-id deletion");
  if (evidence.unresolvedBefore || evidence.unresolvedAfter)
    throw new Error("Eyes POST settlement must precede absence/deletion confirmation");
  if (!evidence.listed && !evidence.storedIdDeleted)
    throw new Error("Eyes cleanup requires confirmed deletion of a stored id or trusted actor listing");
}

/** Terminal delivery has one fixed window in the caller's lifecycle clock. */
export function receiptDeliveryStart(startedAt: string | null, at: string): string {
  return startedAt ?? at;
}

/** Completed review publication requires cleanup, not a success reaction. */
export function successfulReview(
  receipt: { command?: string; status?: string | null | undefined } | null,
): boolean {
  return (
    receipt?.status === "completed" && (receipt.command === "review" || receipt.command === "ultrareview")
  );
}

export type ReceiptEvent = "reply-attempt" | "reply-confirmed" | "acknowledged" | "retry";
export function receiptTransition(
  receipt: {
    status: ReceiptStatus;
    command?: string;
    reply?: string | null;
    reply_kind?: string | null;
    reply_posted_at?: string | null;
    claim_token?: string | null;
  },
  event: ReceiptEvent,
  evidence: {
    ackAdded?: boolean;
    successRemoved?: boolean;
    eyesRemoved?: boolean;
    unresolvedEyes?: boolean;
  } = {},
): { persist: ReceiptEvent; effect: "reply" | "ack-add" | "review-success-delete" | "none" } {
  if (!isTerminalReceipt(receipt.status) || receipt.claim_token)
    throw new Error("Terminal delivery requires an unclaimed outcome");
  if (event === "reply-attempt" && (receipt.reply_posted_at || !receipt.reply))
    throw new Error("Reply attempt needs unconfirmed text intent");
  if (event === "reply-confirmed" && !receipt.reply && receipt.reply_kind !== "review")
    throw new Error("Reply confirmation requires text or explicit posted-review evidence");
  if (
    event === "acknowledged" &&
    (!receipt.reply_posted_at ||
      !(successfulReview(receipt) ? evidence.successRemoved : evidence.ackAdded) ||
      !evidence.eyesRemoved ||
      evidence.unresolvedEyes)
  )
    throw new Error("Acknowledgement requires confirmed reply, ack and settled eyes cleanup");
  return {
    persist: event,
    effect:
      event === "reply-attempt"
        ? "reply"
        : event === "reply-confirmed"
          ? successfulReview(receipt)
            ? "review-success-delete"
            : "ack-add"
          : "none",
  };
}

export type CompositePhase =
  | "authorization"
  | "execution"
  | "dispatched"
  | "cleanup"
  | "reply-pending"
  | "reply-confirmed"
  | "retired";
/** PR metadata gates eligibility/recovery, not persisted REST delivery or retirement. */
export const LIVE_PR_READ_TABLE: Record<CompositePhase, boolean> = {
  authorization: true,
  execution: true,
  dispatched: true,
  cleanup: true,
  "reply-pending": false,
  "reply-confirmed": false,
  retired: false,
};

export type Effect =
  | "eyes-add"
  | "eyes-delete"
  | "review-success-delete"
  | "reply"
  | "ack-add"
  | "fix-ref"
  | DispatchEffect;
export type RetryOwner = "G" | "L" | "S" | "X" | "F" | "I";
/** §48.9 external-effect matrix; guards below refine, never broaden, these cells. */
export const EFFECT_RETRY_TABLE: Record<CompositePhase, Record<Effect, RetryOwner>> = {
  authorization: {
    "eyes-add": "G",
    "eyes-delete": "I",
    "review-success-delete": "I",
    reply: "I",
    "ack-add": "I",
    runner: "I",
    "review-post": "I",
    "prompt-publication": "I",
    "fix-ref": "I",
  },
  execution: {
    "eyes-add": "G",
    "eyes-delete": "I",
    "review-success-delete": "I",
    reply: "I",
    "ack-add": "I",
    runner: "X",
    "review-post": "X",
    "prompt-publication": "X",
    "fix-ref": "I",
  },
  dispatched: {
    "eyes-add": "G",
    "eyes-delete": "I",
    "review-success-delete": "I",
    reply: "I",
    "ack-add": "I",
    runner: "I",
    "review-post": "X",
    "prompt-publication": "I",
    "fix-ref": "F",
  },
  cleanup: {
    "eyes-add": "G",
    "eyes-delete": "I",
    "review-success-delete": "I",
    reply: "L",
    "ack-add": "L",
    runner: "I",
    "review-post": "I",
    "prompt-publication": "I",
    "fix-ref": "I",
  },
  "reply-pending": {
    "eyes-add": "L",
    "eyes-delete": "I",
    "review-success-delete": "I",
    reply: "L",
    "ack-add": "L",
    runner: "I",
    "review-post": "I",
    "prompt-publication": "I",
    "fix-ref": "I",
  },
  "reply-confirmed": {
    "eyes-add": "I",
    "eyes-delete": "L",
    "review-success-delete": "L",
    reply: "I",
    "ack-add": "L",
    runner: "I",
    "review-post": "I",
    "prompt-publication": "I",
    "fix-ref": "I",
  },
  retired: {
    "eyes-add": "I",
    "eyes-delete": "S",
    "review-success-delete": "I",
    reply: "I",
    "ack-add": "I",
    runner: "I",
    "review-post": "I",
    "prompt-publication": "I",
    "fix-ref": "I",
  },
};
export interface EffectSnapshot {
  phase: CompositePhase;
  observed?: boolean;
  stuck?: boolean;
  acknowledged?: boolean;
  trustedIntent?: boolean;
  replyConfirmed?: boolean;
  ackAdded?: boolean;
  successfulReview?: boolean;
  completed?: boolean;
  unresolved?: boolean;
  due?: string | null;
  fixPublication?: boolean;
}
export type DeliveryEffect =
  | "eyes-add"
  | "eyes-delete"
  | "review-success-delete"
  | "ack-add"
  | "reply"
  | "fix-ref";
export type EffectDispatchIdentity = {
  attempts: number;
  eyesAttempt?: string;
  reaction_id?: string;
  previousReplyAttempt?: string | null;
  lane?: RetryOwner;
  claim_token?: string;
  branch?: string;
  commit?: string;
  staleBefore?: string;
};

/** A prepared attempt is not yet a send: ignore its own due time, but recheck
 * every lifecycle guard and anchor the same D step to the actual dispatch clock. */
export function prepareEffectDispatch(
  kind: DeliveryEffect,
  snapshot: EffectSnapshot,
  prior: { attempts: number; started_at: string },
  identity: EffectDispatchIdentity,
  at: string,
) {
  const policy = effectPolicy({ ...snapshot, due: null }, kind, at);
  const intent = effectRetryIntent({ ...prior, attempts: prior.attempts - 1 }, at);
  return {
    ...intent,
    allowed:
      policy.allowed &&
      !intent.stuck_at &&
      prior.attempts === identity.attempts &&
      (identity.lane === undefined || identity.lane === policy.owner),
    owner: policy.owner,
  };
}

export function effectPolicy(s: EffectSnapshot, effect: Effect, at: string) {
  const owner = EFFECT_RETRY_TABLE[s.phase][effect];
  const allowed =
    owner !== "I" &&
    !s.observed &&
    !s.stuck &&
    !s.acknowledged &&
    !s.completed &&
    (!s.due || s.due <= at) &&
    (effect !== "eyes-add" || (!!s.trustedIntent && !s.replyConfirmed && !s.unresolved)) &&
    (effect !== "eyes-delete" ||
      s.phase === "retired" ||
      (!!s.replyConfirmed && (!!s.successfulReview || !!s.ackAdded))) &&
    (effect !== "review-success-delete" || (!!s.replyConfirmed && !!s.successfulReview)) &&
    (effect !== "ack-add" || (!!s.replyConfirmed && s.successfulReview === false)) &&
    (effect !== "reply" || s.phase !== "cleanup") &&
    (effect !== "fix-ref" || !!s.fixPublication);
  return {
    owner,
    allowed,
    reconcile: !!s.unresolved,
    policy: owner === "X" ? ("E" as const) : ("D" as const),
  };
}

export function compositePhase(
  d:
    | (Pick<WebhookDelivery, "status" | "acknowledged_at" | "dispatched_at" | "retry_phase"> &
        WebhookEvidence)
    | null,
  c: ReceiptEvidence | null,
): CompositePhase {
  if (d?.retirement_reason === "unconfigured" || c?.retirement_reason === "unconfigured") return "retired";
  if (c && isTerminalReceipt(c.status)) return c.reply_posted_at ? "reply-confirmed" : "reply-pending";
  // Receipt dispatch/publication is irreversible, even before a late W is superseded.
  if (c?.status === "claimed" && (c.dispatched_at || (c.fix_branch && c.fix_commit))) return "dispatched";
  const participating = participatingWebhook(d, c);
  if (participating && isSilentRetirement(participating.status)) return "retired";
  // Without C, non-silent finished W has no execution phase of its own.
  const live =
    participating && POLL_DISPATCH_TABLE[participating.status] !== "receipt" ? participating : null;
  if (live?.dispatched_at) return "dispatched";
  if (live?.retry_phase === "cleanup") return "cleanup";
  return live && !live.acknowledged_at ? "authorization" : "execution";
}

/** Every stale publication claim either has a bounded F retry or must settle to T.
 * A closed phase is permanent for this recovery, not a retry without durable intent. */
export function fixRecoveryPolicy(s: EffectSnapshot, at: string): "attempt" | "wait" | "fail" {
  if (s.stuck || EFFECT_RETRY_TABLE[s.phase]["fix-ref"] === "I" || !s.fixPublication) return "fail";
  return effectPolicy(s, "fix-ref", at).allowed ? "attempt" : "wait";
}
