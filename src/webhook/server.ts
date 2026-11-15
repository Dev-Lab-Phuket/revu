import type { Database } from "bun:sqlite";
import { StateDb } from "../state/db.ts";
import { type WebhookRepositoryIdentity, decideWebhookIntake } from "./intake.ts";
import type { WebhookDelivery } from "./types.ts";
import { verifyWebhookSignature } from "./verify.ts";

export const WEBHOOK_HANDLING_DEADLINE_MS = 5_000;
export const WEBHOOK_SHUTDOWN_DEADLINE_MS = 15_000;
export const WEBHOOK_AUTH_LOG_INTERVAL_MS = 60_000;
export interface WebhookClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
}
const systemClock: WebhookClock = {
  now: Date.now,
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};
export type WebhookStore = Pick<StateDb, "admitWebhookDelivery" | "cancelQueuedWebhookDeliveries">;
export interface WebhookHandlerOptions {
  state: WebhookStore;
  secret: string;
  repositories: readonly WebhookRepositoryIdentity[];
  path?: string;
  maxBodyBytes?: number;
  maxQueue?: number;
  maxQueuePerPr?: number;
  clock?: WebhookClock;
  log?: (line: string) => void;
  onAccepted?: (delivery: WebhookDelivery) => void;
  /** Explicit host-selected admission; intake itself never executes work. */
  admissionStatus?: "observed" | "pending_ack";
  verify?: typeof verifyWebhookSignature;
}
const answer = (status: number, outcome: string) => Response.json({ outcome }, { status });

/** No event emitter, VCS, Runner or command executor is reachable from this boundary. */
export function createWebhookHandler(options: WebhookHandlerOptions) {
  const clock = options.clock ?? systemClock;
  const maxBytes = options.maxBodyBytes ?? 1_048_576;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error("invalid webhook body cap");
  // StateDb's shared default waits five seconds for writers. Keep the override
  // synchronous and operation-local so HTTP intake never waits on that lock and
  // other users of this connection retain their original contention policy.
  // The state component exposes no connection-policy API; isolate access here.
  const database: Database | undefined =
    options.state instanceof StateDb ? Reflect.get(options.state, "db") : undefined;
  const write = <T>(operation: () => T): T => {
    if (!database) return operation();
    const { timeout } = database.query<{ timeout: number }, []>("PRAGMA busy_timeout").get() ?? {
      timeout: 0,
    };
    database.exec("PRAGMA busy_timeout = 0");
    try {
      return operation();
    } finally {
      database.exec(`PRAGMA busy_timeout = ${timeout}`);
    }
  };
  let draining = false;
  let nextAuthLog = Number.NEGATIVE_INFINITY;
  const active = new Set<() => void>();
  const idle = new Set<() => void>();
  const safeLog = (line: string) => {
    try {
      options.log?.(line);
    } catch {
      /* Diagnostics cannot change persistence outcomes. */
    }
  };
  return {
    drain() {
      draining = true;
    },
    abortPending() {
      draining = true;
      for (const abort of active) abort();
    },
    whenIdle(): Promise<void> {
      if (active.size === 0) return Promise.resolve();
      return new Promise((resolve) => idle.add(resolve));
    },
    async fetch(request: Request): Promise<Response> {
      // These outcomes must not acquire a body reader or authenticate the request.
      const started = clock.now();
      if (new URL(request.url).pathname !== (options.path ?? "/github/webhooks"))
        return answer(404, "not found");
      if (request.method !== "POST") return answer(405, "method not allowed");
      if (draining) return answer(503, "draining");
      let interrupted = false;
      let timedOut = false;
      const interruptedResponse = () =>
        draining ? answer(503, "draining") : answer(timedOut ? 408 : 400, "incomplete body");
      let reader:
        | Pick<ReadableStreamDefaultReader<Uint8Array>, "read" | "cancel" | "releaseLock">
        | undefined;
      let rejectRead!: (error: Error) => void;
      const interruption = new Promise<never>((_, reject) => {
        rejectRead = reject;
      });
      // Handle rejection even if an already-aborted request never begins a read.
      void interruption.catch(() => {});
      const interrupt = () => {
        if (interrupted) return;
        interrupted = true;
        rejectRead(new Error("webhook body interrupted"));
        void reader?.cancel().catch(() => {});
      };
      const expired = () => {
        timedOut = true;
        interrupt();
      };
      const timer = clock.setTimeout(
        expired,
        Math.max(0, WEBHOOK_HANDLING_DEADLINE_MS - (clock.now() - started)),
      );
      active.add(interrupt);
      request.signal.addEventListener("abort", interrupt, { once: true });
      try {
        if (request.signal.aborted) interrupt();
        const chunks: Uint8Array[] = [];
        let size = 0;
        if (!interrupted && request.body) {
          reader = request.body.getReader();
          while (true) {
            const part = await Promise.race([reader.read(), interruption]);
            if (interrupted) return interruptedResponse();
            if (part.done) break;
            size += part.value.byteLength;
            if (size > maxBytes) {
              void reader.cancel().catch(() => {});
              return answer(413, "body too large");
            }
            chunks.push(part.value);
          }
        }
        if (clock.now() - started >= WEBHOOK_HANDLING_DEADLINE_MS) expired();
        if (interrupted) return interruptedResponse();
        if (draining) return answer(503, "draining");
        if (!/^application\/json\s*(?:;|$)/i.test(request.headers.get("content-type") ?? ""))
          return answer(415, "JSON required");
        const body = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          body.set(chunk, offset);
          offset += chunk.byteLength;
        }
        if (
          !(options.verify ?? verifyWebhookSignature)(
            body,
            request.headers.get("x-hub-signature-256"),
            options.secret,
          )
        ) {
          if (clock.now() >= nextAuthLog) {
            nextAuthLog = clock.now() + WEBHOOK_AUTH_LOG_INTERVAL_MS;
            safeLog("webhook authentication failed");
          }
          return answer(401, "unauthorized");
        }
        const deliveryId = request.headers.get("x-github-delivery");
        const event = request.headers.get("x-github-event");
        if (!deliveryId?.trim() || !event?.trim()) return answer(400, "missing envelope");
        let payload: unknown;
        try {
          payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
        } catch {
          return answer(400, "invalid JSON");
        }
        const receivedAt = new Date(clock.now()).toISOString();
        // Deletion is authenticated and scoped by the same pure intake checks. The
        // scoped UPDATE itself recognizes known queued comments; no deletion row
        // is inserted, and repeating a deletion is an idempotent 200.
        const knownComments: { repo: string; pr: number; comment_id: string }[] = [];
        if (payload && typeof payload === "object") {
          const p = payload as {
            action?: unknown;
            repository?: { full_name?: unknown };
            issue?: { number?: unknown };
            comment?: { id?: unknown };
          };
          if (
            p.action === "deleted" &&
            typeof p.repository?.full_name === "string" &&
            typeof p.issue?.number === "number" &&
            (typeof p.comment?.id === "number" || typeof p.comment?.id === "string")
          )
            knownComments.push({
              repo: p.repository.full_name,
              pr: p.issue.number,
              comment_id: String(p.comment.id),
            });
        }
        const decision = decideWebhookIntake({
          event,
          payload,
          deliveryId,
          receivedAt,
          repositories: options.repositories,
          knownComments,
        });
        if (decision.kind === "ping" || decision.kind === "ignored") return answer(200, decision.kind);
        try {
          if (decision.kind === "cancel") {
            const cancelled = write(() =>
              options.state.cancelQueuedWebhookDeliveries({ ...decision, now: receivedAt }),
            );
            return answer(200, cancelled > 0 ? "cancelled" : "ignored");
          }
          const result = write(() =>
            options.state.admitWebhookDelivery(decision.delivery, {
              status: options.admissionStatus ?? "observed",
              configuredRepos: options.repositories.map((identity) => identity.repo),
              ...(options.maxQueue !== undefined ? { max_queue: options.maxQueue } : {}),
              ...(options.maxQueuePerPr !== undefined ? { max_queue_per_pr: options.maxQueuePerPr } : {}),
            }),
          );
          if (result.status === "duplicate") return answer(200, "duplicate");
          if (result.status === "full") return answer(503, "queue full");
          try {
            options.onAccepted?.(result.delivery);
          } catch {
            /* Durable acceptance is not undone by output failure. */
          }
          return answer(202, "observed");
        } catch {
          safeLog("webhook database operation failed");
          return answer(500, "database failure");
        }
      } catch {
        return interruptedResponse();
      } finally {
        clock.clearTimeout(timer);
        request.signal.removeEventListener("abort", interrupt);
        active.delete(interrupt);
        reader?.releaseLock();
        if (active.size === 0) {
          for (const resolve of idle) resolve();
          idle.clear();
        }
      }
    },
  };
}

export function startWebhookServer(
  options: WebhookHandlerOptions & { hostname?: string; port?: number; shutdownDeadlineMs?: number },
) {
  const shutdownDeadlineMs = options.shutdownDeadlineMs ?? WEBHOOK_SHUTDOWN_DEADLINE_MS;
  if (!Number.isSafeInteger(shutdownDeadlineMs) || shutdownDeadlineMs < 1)
    throw new Error("invalid webhook shutdown deadline");
  const clock = options.clock ?? systemClock;
  const handler = createWebhookHandler(options);
  // Bun's transport cap must not preempt path/method precedence; the handler
  // applies the configured byte cap incrementally, before authentication.
  const server = Bun.serve({
    hostname: options.hostname ?? "127.0.0.1",
    port: options.port ?? 8787,
    maxRequestBodySize: Number.MAX_SAFE_INTEGER,
    fetch: handler.fetch,
  });
  let stopped: Promise<void> | undefined;
  return {
    server,
    drain: handler.drain,
    stop(): Promise<void> {
      if (stopped) return stopped;
      handler.drain();
      handler.abortPending();
      stopped = (async () => {
        // Keep intake draining until active handlers have produced their responses.
        // Bun's graceful stop then waits for the transport to send those responses.
        const deadline = clock.setTimeout(() => {
          void server.stop(true);
        }, shutdownDeadlineMs);
        try {
          await handler.whenIdle();
          await server.stop();
        } finally {
          clock.clearTimeout(deadline);
        }
      })();
      return stopped;
    },
  };
}
