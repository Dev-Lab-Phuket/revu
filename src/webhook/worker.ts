import { randomUUID } from "node:crypto";
import type { StateDb } from "../state/db.ts";
import { leaseOwnership } from "./lifecycle.ts";
import {
  WEBHOOK_LEASE_HEARTBEAT_MS,
  WEBHOOK_SERVICE_LEASE,
  type WebhookDelivery,
  type WebhookLane,
} from "./types.ts";

export interface WebhookClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
const systemClock: WebhookClock = {
  now: Date.now,
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};
export class WebhookWorkerRefusal extends Error {
  readonly exitCode = 2;
}
export interface WebhookWorkContext {
  owner: string;
  signal: AbortSignal;
  /** Recheck immediately before external effects; uncertainty is ownership loss. */
  owns(): boolean;
}
export interface WebhookWorkerOptions {
  state: Pick<
    StateDb,
    | "acquireServiceLease"
    | "renewServiceLease"
    | "releaseServiceLease"
    | "ownsWebhookWorker"
    | "recoverWebhookDeliveries"
    | "nextWebhookDelivery"
    | "claimWebhookDelivery"
    | "nextWebhookAttemptAt"
    | "settleWebhookShutdown"
    | "settleWebhookCallback"
  >;
  owner?: string;
  configuredRepos?: readonly string[];
  clock?: WebhookClock;
  /** CLI may pass its already acquired lease; it must use this same owner. */
  leaseAcquired?: boolean;
  acknowledge(delivery: WebhookDelivery, context: WebhookWorkContext): Promise<void>;
  execute(delivery: WebhookDelivery, context: WebhookWorkContext): Promise<void>;
  maintain(context: WebhookWorkContext): Promise<void>;
  onError?(error: unknown): void;
  onLeaseLost?(): void;
  shutdownDeadlineMs?: number;
}

/** Scheduling only. Callbacks own policy and must persist a fenced transition. */
export function startWebhookWorker(options: WebhookWorkerOptions) {
  const { state } = options;
  const clock = options.clock ?? systemClock;
  const owner = options.owner ?? randomUUID();
  const timestamp = () => new Date(clock.now()).toISOString();
  const lease = { name: WEBHOOK_SERVICE_LEASE, owner };
  if (
    options.leaseAcquired
      ? !state.renewServiceLease({ ...lease, now: timestamp() })
      : !state.acquireServiceLease({ ...lease, now: timestamp() })
  )
    throw new WebhookWorkerRefusal("webhook-worker lease is active or displaced");
  const abort = new AbortController();
  const ackAbort = new AbortController();
  const timers = new Map<string, unknown>();
  const active = new Map<string, Promise<void>>();
  let stopped = false;
  let lost = false;
  let stopping: Promise<void> | undefined;
  let retired = false;
  const unsettled = new Map<
    WebhookLane,
    { delivery_id: string; claim_generation: number; claim_lane: WebhookLane }
  >();
  const settle = (lane: WebhookLane) => {
    const claim = unsettled.get(lane);
    if (!claim) return;
    try {
      // Settlement throws on a rejected CAS; keep this entry for heartbeat retry.
      state.settleWebhookCallback({ ...claim, owner, now: timestamp() });
      unsettled.delete(lane);
    } catch (error) {
      options.onError?.(error);
    }
  };
  const clearTimers = () => {
    for (const handle of timers.values()) clock.clearTimeout(handle);
    timers.clear();
  };
  const lose = () => {
    if (lost || stopped) return;
    lost = true;
    stopped = true;
    clearTimers();
    abort.abort(new Error("webhook worker ownership lost"));
    ackAbort.abort(new Error("webhook worker ownership lost"));
    options.onLeaseLost?.();
  };
  const ownershipLost = (error?: unknown) => {
    lose();
    if (error !== undefined) options.onError?.(error);
  };
  const context: WebhookWorkContext = {
    owner,
    signal: abort.signal,
    owns: leaseOwnership(() => !lost && !retired && state.ownsWebhookWorker(owner), ownershipLost),
  };
  const renew = leaseOwnership(
    () => !lost && !retired && state.renewServiceLease({ ...lease, now: timestamp() }),
    ownershipLost,
  );
  const schedule = (key: string, delay: number, callback: () => void) => {
    if (stopped) return;
    if (timers.has(key)) clock.clearTimeout(timers.get(key));
    timers.set(
      key,
      clock.setTimeout(
        () => {
          timers.delete(key);
          callback();
        },
        Math.max(0, delay),
      ),
    );
  };
  const wake = (lane: WebhookLane) => {
    if (stopped || active.has(lane)) return;
    const task = Promise.resolve()
      .then(async () => {
        if (!context.owns()) return;
        if (unsettled.has(lane)) return;
        const due = state.nextWebhookDelivery(lane, timestamp());
        if (!due) return;
        // Remember the candidate before the DB write: even an ambiguous claim
        // failure must be settled on a later successful heartbeat.
        unsettled.set(lane, {
          delivery_id: due.delivery_id,
          claim_generation: due.claim_generation + 1,
          claim_lane: lane,
        });
        const claimed = state.claimWebhookDelivery({
          delivery_id: due.delivery_id,
          owner,
          lane,
          now: timestamp(),
          ...(options.configuredRepos ? { configuredRepos: options.configuredRepos } : {}),
        });
        if (!claimed) {
          unsettled.delete(lane);
          options.onError?.(
            new Error(`Webhook claim rejected for ${due.delivery_id}; retrying winner discovery`),
          );
          return;
        }
        unsettled.set(lane, {
          delivery_id: claimed.delivery_id,
          claim_generation: claimed.claim_generation,
          claim_lane: lane,
        });
        await (lane === "ack" ? options.acknowledge : options.execute)(
          claimed,
          lane === "ack" ? { ...context, signal: ackAbort.signal } : context,
        );
      })
      .catch((error: unknown) => options.onError?.(error))
      .finally(() => {
        active.delete(lane);
        if (stopped) return;
        settle(lane);
        // Failed settlement blocks this lane until a later wake (normally heartbeat).
        if (unsettled.has(lane)) return;
        try {
          const at = state.nextWebhookAttemptAt(lane);
          if (at) schedule(lane, Math.max(1, Date.parse(at) - clock.now()), () => wake(lane));
        } catch (error) {
          options.onError?.(error);
          // The heartbeat retries both settlement and scheduling after DB recovery.
        }
        // Acknowledgement can make execution eligible without an HTTP notification.
        if (lane === "ack") notify("execution");
      });
    active.set(lane, task);
  };
  const notify = (lane?: WebhookLane) => {
    for (const key of lane ? [lane] : (["ack", "execution"] as const))
      if (!active.has(key)) schedule(key, 0, () => wake(key));
  };
  const maintenance = () => {
    if (stopped) return;
    // Heartbeat is independent of potentially long-running maintenance policy.
    if (!renew()) return;
    schedule("heartbeat", WEBHOOK_LEASE_HEARTBEAT_MS, maintenance);
    if (!active.has("maintenance")) {
      const task = Promise.resolve()
        .then(() => options.maintain(context))
        .catch((error: unknown) => options.onError?.(error))
        .finally(() => active.delete("maintenance"));
      active.set("maintenance", task);
    }
    notify();
  };
  try {
    state.recoverWebhookDeliveries({ owner, now: timestamp() });
    notify();
    schedule("heartbeat", WEBHOOK_LEASE_HEARTBEAT_MS, maintenance);
  } catch (error) {
    clearTimers();
    state.releaseServiceLease(lease);
    throw error;
  }
  return {
    owner,
    notify,
    get ownershipLost() {
      return lost;
    },
    /** Cancels timers immediately; callbacks must observe signal and owns(). */
    stop(): Promise<void> {
      if (stopping) return stopping;
      stopped = true;
      clearTimers();
      abort.abort(new Error("webhook worker stopped"));
      stopping = (async () => {
        let deadline: unknown;
        try {
          await Promise.race([
            Promise.allSettled([...active.values()]),
            new Promise<void>((resolve) => {
              deadline = clock.setTimeout(resolve, options.shutdownDeadlineMs ?? 15_000);
            }),
          ]);
        } finally {
          if (deadline !== undefined) clock.clearTimeout(deadline);
          retired = true;
          try {
            state.settleWebhookShutdown({ owner, now: timestamp() });
          } finally {
            ackAbort.abort(new Error("webhook cleanup window ended"));
            state.releaseServiceLease(lease);
          }
        }
      })();
      return stopping;
    },
  };
}
