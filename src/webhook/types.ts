import type { RevuCommand } from "../feedback/commands.ts";
import { retryDelay } from "./lifecycle.ts";

/** Shared receive-only webhook contracts. No payload, signature or secret belongs here. */
export const WEBHOOK_STATUSES = [
  "observed",
  "pending_ack",
  "queued",
  "running",
  "done",
  "deferred",
  "untrusted",
  "cancelled",
  "superseded",
  "expired",
] as const;
export type WebhookDeliveryStatus = (typeof WEBHOOK_STATUSES)[number];

/** Observations never become executable; deferred deliveries still consume capacity. */
export const WEBHOOK_LIFECYCLE: Record<WebhookDeliveryStatus, "finished" | "nonterminal"> = {
  observed: "finished",
  pending_ack: "nonterminal",
  queued: "nonterminal",
  running: "nonterminal",
  done: "finished",
  deferred: "nonterminal",
  untrusted: "finished",
  cancelled: "finished",
  superseded: "finished",
  expired: "finished",
};
export const WEBHOOK_NONTERMINAL_STATUSES = WEBHOOK_STATUSES.filter(
  (status) => WEBHOOK_LIFECYCLE[status] === "nonterminal",
);
export const WEBHOOK_FINISHED_STATUSES = WEBHOOK_STATUSES.filter(
  (status) => WEBHOOK_LIFECYCLE[status] === "finished",
);
export const WEBHOOK_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const WEBHOOK_LEASE_STALE_MS = 10 * 60 * 1000;
export const WEBHOOK_LEASE_HEARTBEAT_MS = 60 * 1000;

export interface WebhookDeliveryInput {
  delivery_id: string;
  event: string;
  repo: string;
  pr: number;
  comment_id: string;
  actor: string;
  body_digest: string;
  command: RevuCommand;
  created_at: string;
  received_at: string;
}
export interface WebhookDelivery extends WebhookDeliveryInput {
  status: WebhookDeliveryStatus;
  /** Terminal retirement code; independent of private error diagnostics. */
  retirement_reason?: "unconfigured" | null;
  attempts: number;
  /** Monotonic across lanes and retry-phase counter resets. */
  claim_generation: number;
  claim_lane: WebhookLane | null;
  next_attempt_at: string | null;
  last_error: string | null;
  worker_owner: string | null;
  updated_at: string;
  /** NULL on legacy rows: never infer acknowledgement from deferred status. */
  retry_phase: WebhookRetryPhase | null;
  acknowledged_at: string | null;
  /** Trusted live head captured at acknowledgement, for terminal timeout delivery only. */
  acknowledged_head: string | null;
  command_claim_token: string | null;
  spend_blocked_by: string | null;
  /** Persist before dispatch; a recovered dispatched command must not be rerun. */
  dispatched_at: string | null;
}

export type WebhookRetryPhase = "authorization" | "execution" | "metadata" | "cleanup";
export type WebhookLane = "ack" | "execution";
export const WEBHOOK_SERVICE_LEASE = "webhook-worker";
export const WEBHOOK_COMMAND_DEADLINE_MS = 24 * 60 * 60 * 1000;

/** Attempt is one-based. Policy decides when the deadline is terminal. */
export function webhookRetryDelay(phase: WebhookRetryPhase, attempt: number): number {
  return retryDelay(phase === "cleanup" ? "D" : "E", attempt);
}

export interface WebhookClaimInput {
  delivery_id: string;
  owner: string;
  lane: WebhookLane;
  now: string;
  configuredRepos?: readonly string[];
}

export interface WebhookClaimFence {
  claim_generation: number;
  claim_lane: WebhookLane | null;
}

export interface WebhookTransitionInput extends WebhookClaimFence {
  delivery_id: string;
  owner: string;
  status: Exclude<WebhookDeliveryStatus, "observed" | "running" | "pending_ack">;
  now: string;
  /** lifecycle.ts derives the retry deadline from this phase and the persisted attempt count. */
  phase?: WebhookRetryPhase;
  error?: string;
  permissionAttempt?: number;
}
export type WebhookAdmissionResult =
  | { status: "inserted"; delivery: WebhookDelivery }
  | { status: "duplicate"; delivery: WebhookDelivery }
  | { status: "full"; scope: "global" | "pr" };
export interface WebhookAdmissionOptions {
  configuredRepos?: readonly string[];
  max_queue?: number;
  max_queue_per_pr?: number;
  /** Defaults to observed; future execution must explicitly request pending_ack. */
  status?: "observed" | "pending_ack";
}
