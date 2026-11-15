import { randomUUID } from "node:crypto";
import { sanitizedGitEnv } from "../child-env.ts";
import type { Config } from "../config.ts";
import { GitHubAppAuth, GitHubAppHttpError } from "../github-app.ts";
import { expandPath, parseGithubOrigin } from "../path.ts";
import { runSignalLifecycle } from "../runner/process.ts";
import { StateDb } from "../state/db.ts";
import type { WebhookRepositoryIdentity } from "../webhook/intake.ts";
import { startWebhookServer } from "../webhook/server.ts";
import { startWebhookService } from "../webhook/service.ts";
import { WEBHOOK_LEASE_HEARTBEAT_MS, WEBHOOK_STATUSES, type WebhookDelivery } from "../webhook/types.ts";
import { loadWebhookSecret } from "../webhook/verify.ts";
import { WebhookStartupRefusal, validateWebhookMode, validateWebhookOptions } from "./webhook-options.ts";

export interface WebhookServeOptions {
  listen?: string;
  ackOnly?: boolean;
  execute?: boolean;
  signal?: AbortSignal;
  state?: StateDb;
  stdout?: (line: string) => void;
  repositories?: readonly WebhookRepositoryIdentity[];
  resolveIdentities?: (
    config: Config,
    state: StateDb,
    signal?: AbortSignal,
  ) => Promise<readonly WebhookRepositoryIdentity[]>;
  loadSecret?: typeof loadWebhookSecret;
  startServer?: typeof startWebhookServer;
  clock?: Parameters<typeof startWebhookService>[0]["clock"];
  provider?: Parameters<typeof startWebhookService>[0]["provider"];
  deps?: Parameters<typeof startWebhookService>[0]["deps"];
  shutdownDeadlineMs?: number;
  now?: () => number;
  setInterval?: (callback: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval?: typeof clearInterval;
}

async function untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (!signal) return work;
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([work, cancelled]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** Trusted installation overrides win; otherwise refresh identity once at startup.
 * Do not reuse the persistent installation cache: its interface has no freshness
 * metadata. Startup reads never mint tokens and never reach the HTTP handler.
 */
export async function resolveWebhookIdentities(
  config: Config,
  state: StateDb,
  signal?: AbortSignal,
): Promise<WebhookRepositoryIdentity[]> {
  signal?.throwIfAborted();
  if (config.github.auth !== "app" || !config.github.app_id)
    throw new WebhookStartupRefusal("webhook receive-only intake requires a configured GitHub App identity");
  const auth = new GitHubAppAuth({
    appId: config.github.app_id,
    privateKeyPath: config.github.private_key_path,
    installations: config.github.installations,
    fetch: (url, init) => {
      signal?.throwIfAborted();
      const requestSignal = signal
        ? AbortSignal.any([signal, ...(init?.signal ? [init.signal] : [])])
        : init?.signal;
      return fetch(url, { ...init, ...(requestSignal ? { signal: requestSignal } : {}) });
    },
  });
  const app = await untilAborted(auth.appIdentity(), signal).catch(() => {
    signal?.throwIfAborted();
    throw new WebhookStartupRefusal("webhook App identity unavailable");
  });
  if (!app.slug) throw new WebhookStartupRefusal("webhook App identity unavailable");
  const identities: WebhookRepositoryIdentity[] = [];
  for (const repo of config.repos) {
    signal?.throwIfAborted();
    const proc = Bun.spawn(["git", "config", "--get", "remote.origin.url"], {
      cwd: expandPath(repo.path),
      env: sanitizedGitEnv(),
      stdout: "pipe",
      stderr: "ignore",
      ...(signal ? { signal } : {}),
      timeout: 15_000,
      killSignal: "SIGKILL",
    });
    const [code, remote] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
    signal?.throwIfAborted();
    if (code) throw new WebhookStartupRefusal("webhook repository identity unavailable");
    const name = parseGithubOrigin(remote.trim());
    const installationId = await untilAborted(auth.resolveInstallation(name), signal).catch(
      (error: unknown) => {
        signal?.throwIfAborted();
        if (
          error instanceof GitHubAppHttpError &&
          error.status === 404 &&
          error.method === "GET" &&
          error.path === `/repos/${name.toLowerCase()}/installation`
        ) {
          console.warn(`webhook: skipping ${name} (GitHub App not installed)`);
          return null;
        }
        throw new WebhookStartupRefusal(`webhook App installation unavailable for ${name}`);
      },
    );
    signal?.throwIfAborted();
    if (installationId === null) continue;
    state.setRepoInstallation(name, installationId);
    identities.push({ repo: name, path: repo.path, installationId, expectedBotLogin: `${app.slug}[bot]` });
  }
  return identities;
}

export function webhookIntentLine(delivery: WebhookDelivery): string {
  const wording = {
    review: "would react eyes and run review",
    ultrareview: "would react eyes and run ultrareview",
    ignore: "would react eyes and ignore PR",
    fix: "would react eyes and run fix",
    question: "would react eyes and answer question",
  }[delivery.command];
  // Do not interpolate actor, digest, comment text or provider errors.
  const repo = delivery.repo.replace(/[^A-Za-z0-9_.\/-]/g, "").slice(0, 201);
  const comment = delivery.comment_id.replace(/[^0-9]/g, "").slice(0, 32);
  return `${wording} for ${repo}#${delivery.pr} comment ${comment} (receive-only)`;
}

/** Acquires no command host in receive-only: observed rows cannot become execution candidates. */
export async function startWebhookServe(config: Config, options: WebhookServeOptions = {}) {
  const address = validateWebhookOptions({ ...options, listen: options.listen ?? config.webhook.listen });
  const mode = validateWebhookMode(options);
  if (mode !== "receive-only" && config.github.auth !== "app")
    throw new WebhookStartupRefusal('--ack-only and --execute require [github] auth = "app"');
  options.signal?.throwIfAborted();
  const secret = await (options.loadSecret ?? loadWebhookSecret)(config.webhook.secret_file);
  options.signal?.throwIfAborted();
  const state = options.state ?? (await StateDb.open());
  const owner = randomUUID();
  const name = "webhook-worker";
  const now = () => new Date((options.now ?? Date.now)()).toISOString();
  let owned = false;
  let server: ReturnType<typeof startWebhookServer> | undefined;
  let worker: ReturnType<typeof startWebhookService> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let stopped: Promise<void> | undefined;
  let lost = false;
  let finish!: () => void;
  const closed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const stop = (): Promise<void> => {
    if (stopped) return stopped;
    server?.drain();
    if (heartbeat !== undefined) (options.clearInterval ?? clearInterval)(heartbeat);
    stopped = (async () => {
      try {
        await Promise.all([server?.stop(), worker?.stop()]);
      } finally {
        try {
          if (owned) state.releaseServiceLease({ name, owner });
        } finally {
          owned = false;
          if (!options.state) state.close();
          finish();
        }
      }
    })();
    return stopped;
  };
  try {
    options.signal?.throwIfAborted();
    if (!state.acquireServiceLease({ name, owner, now: now() }))
      throw new WebhookStartupRefusal("webhook-worker lease is active");
    owned = true;
    const repositories =
      options.repositories ??
      (await untilAborted(
        (options.resolveIdentities ?? resolveWebhookIdentities)(config, state, options.signal),
        options.signal,
      ));
    options.signal?.throwIfAborted();
    if (!repositories.length) {
      state.retireUnconfiguredWebhookRepositories({ owner, configuredRepos: [], now: now() });
      throw new WebhookStartupRefusal("webhook: GitHub App is not installed on any configured repository");
    }
    if (repositories.some((repo) => !repo.installationId || !repo.expectedBotLogin))
      throw new WebhookStartupRefusal("webhook cached identity unavailable");
    // DB-only withdrawal runs in every mode so receive-only cannot preserve stale execution authority.
    state.retireUnconfiguredWebhookRepositories({
      owner,
      configuredRepos: repositories.map((repo) => repo.repo),
      now: now(),
    });
    state.pruneWebhookDeliveries(now());
    const output = (line: string) => {
      try {
        (options.stdout ?? console.log)(line);
      } catch {
        /* metadata only */
      }
    };
    // No await may separate this ownership check from opening intake.
    if (!state.renewServiceLease({ name, owner, now: now() }))
      throw new WebhookStartupRefusal("webhook-worker ownership lost during startup");
    options.signal?.throwIfAborted();
    server = (options.startServer ?? startWebhookServer)({
      ...address,
      ...(options.shutdownDeadlineMs !== undefined ? { shutdownDeadlineMs: options.shutdownDeadlineMs } : {}),
      path: config.webhook.path,
      maxBodyBytes: config.webhook.max_body_bytes,
      maxQueue: config.webhook.max_queue,
      maxQueuePerPr: config.webhook.max_queue_per_pr,
      state,
      secret,
      repositories,
      log: output,
      admissionStatus: mode === "receive-only" ? "observed" : "pending_ack",
      onAccepted: (delivery) => {
        if (mode === "receive-only") output(webhookIntentLine(delivery));
        else worker?.notify();
      },
    });
    if (mode !== "receive-only") {
      worker = startWebhookService({
        config,
        state,
        owner,
        repositories,
        mode,
        ...(options.clock ? { clock: options.clock } : {}),
        ...(options.provider ? { provider: options.provider } : {}),
        ...(options.deps ? { deps: options.deps } : {}),
        ...(options.shutdownDeadlineMs !== undefined
          ? { shutdownDeadlineMs: options.shutdownDeadlineMs }
          : {}),
        ...(options.now ? { now: options.now } : {}),
        onLeaseLost: () => {
          lost = true;
          void stop().catch(() => {});
        },
      });
    }
    let renewalFailures = 0;
    if (!worker)
      heartbeat = (
        options.setInterval ?? ((callback, ms) => setInterval(callback, ms) as ReturnType<typeof setInterval>)
      )(() => {
        try {
          if (state.renewServiceLease({ name, owner, now: now() })) {
            renewalFailures = 0;
            return;
          }
        } catch {
          if (++renewalFailures < 3) return;
        }
        lost = true;
        server?.drain();
        output("webhook ownership lost or uncertain; stopping intake");
        void stop().catch(() => {});
      }, WEBHOOK_LEASE_HEARTBEAT_MS);
    return {
      server,
      stop,
      closed,
      get ownershipLost() {
        return lost;
      },
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

export async function runWebhookServe(config: Config, options: WebhookServeOptions = {}): Promise<number> {
  const lifecycle = options.signal ? undefined : runSignalLifecycle();
  const signal = options.signal ?? lifecycle?.signal;
  let service: Awaited<ReturnType<typeof startWebhookServe>> | undefined;
  let abort: (() => void) | undefined;
  try {
    service = await startWebhookServe(config, { ...options, ...(signal ? { signal } : {}) });
    const running = service;
    abort = () => {
      void running.stop().catch(() => {});
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    await running.closed;
    return running.ownershipLost ? 1 : 0;
  } catch (error) {
    if (signal?.aborted) return 0;
    throw error;
  } finally {
    if (abort) signal?.removeEventListener("abort", abort);
    lifecycle?.dispose();
    await service?.stop();
  }
}

export interface WebhookStatusOptions {
  state?: StateDb;
  outputFormat?: "text" | "json";
  stdout?: (line: string) => void;
}
export async function runWebhookStatus(options: WebhookStatusOptions = {}) {
  const state = options.state ?? (await StateDb.open());
  try {
    const counts = state.webhookDeliveryCounts();
    // Explicit projection: last_error, actor and digest must not reach output.
    const recent = state.listWebhookDeliveries({ limit: 20 }).map((row) => ({
      delivery_id: row.delivery_id,
      event: row.event,
      repo: row.repo,
      pr: row.pr,
      comment_id: row.comment_id,
      command: row.command,
      status: row.status,
      retirement_reason: row.retirement_reason ?? null,
      attempts: row.attempts,
      next_attempt_at: row.next_attempt_at,
      created_at: row.created_at,
      received_at: row.received_at,
      updated_at: row.updated_at,
    }));
    const deferred = state.listDeferredWebhookDeliveries();
    const stuck = state.listStuckPrCommands().map((row) => ({
      repo: row.repo,
      pr: row.pr,
      comment_id: row.comment_id,
      reason: row.delivery_error,
      fix: `Check App Issues:write and conversation access, then revu webhook retry ${row.repo} ${row.pr} ${row.comment_id}`,
    }));
    for (const row of state.listStuckCommandEffects()) {
      if (!stuck.some((c) => c.repo === row.repo && c.pr === row.pr && c.comment_id === row.comment_id))
        stuck.push({
          repo: row.repo,
          pr: row.pr,
          comment_id: row.comment_id,
          reason: `${row.effect}: ${row.error ?? "unresolved effect"}`,
          fix: "Check App access and reconcile unresolved remote eyes requests; repair silent cleanup without resetting execution.",
        });
    }
    const result = { counts, recent, deferred, stuck };
    const output = options.stdout ?? console.log;
    if (options.outputFormat === "json") output(JSON.stringify(result));
    else {
      output(WEBHOOK_STATUSES.map((status) => `${status}: ${counts[status]}`).join("\n"));
      for (const row of deferred)
        output(
          `deferred ${row.repo}#${row.pr} comment ${row.comment_id} next=${row.next_attempt_at ?? "-"} reason=${row.reason ?? "capacity unavailable"}`,
        );
      for (const row of stuck)
        output(
          `stuck ${row.repo}#${row.pr} comment ${row.comment_id}: ${row.reason ?? "delivery unavailable"}; ${row.fix}`,
        );
      for (const row of recent)
        output(
          `${row.delivery_id} ${row.status} ${row.repo}#${row.pr} comment ${row.comment_id} ${row.command} retirement=${row.retirement_reason ?? "-"} attempts=${row.attempts} next=${row.next_attempt_at ?? "-"} created=${row.created_at} received=${row.received_at} updated=${row.updated_at} event=${row.event}`,
        );
    }
    return result;
  } finally {
    if (!options.state) state.close();
  }
}
