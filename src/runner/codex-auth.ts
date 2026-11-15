import { CodexLockBusyError, withCodexAuthLock } from "./codex-auth-lock.ts";
import {
  type CodexCredentialPolicy,
  type CodexCredentialSnapshot,
  type CodexCredentialStore,
  assertCodexOwnerLocal,
  validateCodexCredentials,
} from "./codex-credentials.ts";
import {
  CodexLoginFailure,
  CodexOAuthCancelled,
  type CodexOAuthUI,
  isolatedCodexOAuth,
} from "./codex-isolation.ts";

export const CODEX_LOGIN_EXPIRED = "ChatGPT login expired; run `revu auth login openai-codex`";
export interface CodexAuthOptions {
  signal?: AbortSignal;
  deadline?: number;
  timeoutMs?: number;
  lockTimeoutMs?: number;
}
export interface CodexAuthDeps {
  oauth?: typeof isolatedCodexOAuth;
  now?: () => number;
}
export class CodexAuthInterruptedError extends Error {}
function checkCancellation(signal: AbortSignal): void {
  if (signal.aborted) throw new CodexAuthInterruptedError("Codex authentication cancelled");
}
function validateOperationOptions(options: CodexAuthOptions): void {
  if (
    (options.deadline !== undefined && !Number.isFinite(options.deadline)) ||
    (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0))
  )
    throw new Error("Codex authentication invalid deadline");
}
/** Cancellation covers lock wait, worker lifetime AND the parent commit. No Promise.race on writes. */
async function operation<T>(
  options: CodexAuthOptions,
  fn: (signal: AbortSignal, check: () => void) => Promise<T>,
  maximum = 60_000,
): Promise<T> {
  validateOperationOptions(options);
  const deadline = Math.min(
    options.deadline ?? Number.POSITIVE_INFINITY,
    Date.now() + Math.min(options.timeoutMs ?? maximum, maximum),
  );
  const controller = new AbortController();
  const check = () => {
    // Timers cannot run during synchronous persistence; the absolute check covers that interval too.
    if (Date.now() >= deadline) controller.abort();
    checkCancellation(controller.signal);
  };
  const timer = setTimeout(() => controller.abort(), Math.max(0, deadline - Date.now()));
  const cancel = () => controller.abort();
  options.signal?.addEventListener("abort", cancel, { once: true });
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  if (options.signal?.aborted) cancel();
  try {
    check();
    const result = await fn(controller.signal, check);
    check();
    return result;
  } catch (error) {
    check();
    if (error instanceof CodexLockBusyError)
      throw new CodexAuthInterruptedError("Codex authentication lock interrupted");
    throw error;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", cancel);
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
  }
}
function lockOptions(options: CodexAuthOptions, signal: AbortSignal) {
  return {
    signal,
    timeoutMs: Math.max(
      0,
      Math.min(options.lockTimeoutMs ?? 60_000, (options.deadline ?? Number.POSITIVE_INFINITY) - Date.now()),
    ),
  };
}

/** Auth only; no runner routing, credential discovery, or subscription requests. */
export class CodexAuth {
  readonly #store: CodexCredentialStore;
  readonly #oauth: typeof isolatedCodexOAuth;
  readonly #now: () => number;
  constructor(
    store: CodexCredentialStore,
    context: CodexCredentialPolicy["context"],
    deps: CodexAuthDeps = {},
  ) {
    assertCodexOwnerLocal(context);
    this.#store = store;
    this.#oauth = deps.oauth ?? isolatedCodexOAuth;
    this.#now = deps.now ?? Date.now;
  }
  status(): { loggedIn: boolean; expires?: number; accountId?: string } {
    const credentials = this.#store.read();
    if (!credentials) return { loggedIn: false };
    return {
      loggedIn: true,
      expires: credentials.expires,
      ...(credentials.accountId ? { accountId: credentials.accountId.slice(-4) } : {}),
    };
  }
  task(): CodexAuthTask {
    return new CodexAuthTask((rejected, options, failed) => this.acquire(rejected, options, failed));
  }
  async login(ui: CodexOAuthUI, options: CodexAuthOptions = {}): Promise<void> {
    // Reject invalid options before the storage classifier, without creating operation resources.
    validateOperationOptions(options);
    const classify = (error: unknown, category: "store-lock" | "oauth-completion" | "storage-save") => {
      if (
        error instanceof CodexLoginFailure ||
        error instanceof CodexOAuthCancelled ||
        error instanceof CodexAuthInterruptedError
      )
        return error;
      return new CodexLoginFailure(category);
    };
    try {
      await operation(
        options,
        (signal, check) =>
          withCodexAuthLock(
            this.#store,
            async (locked) => {
              check();
              let credentials: ReturnType<typeof validateCodexCredentials>;
              try {
                credentials = validateCodexCredentials(
                  await this.#oauth({ ...options, signal, operation: "login", ui }),
                );
              } catch (error) {
                throw classify(error, "oauth-completion");
              }
              check();
              try {
                locked.write(credentials);
              } catch (error) {
                throw classify(error, "storage-save");
              }
              // Synchronous write/fsync/rename/cleanup is fully drained before cancellation is reported.
              check();
            },
            lockOptions(options, signal),
          ),
        300_000,
      );
    } catch (error) {
      throw classify(error, "store-lock");
    }
  }
  async logout(options: CodexAuthOptions = {}): Promise<void> {
    await operation(options, (signal, check) =>
      withCodexAuthLock(
        this.#store,
        (locked) => {
          check();
          locked.logout();
          check();
        },
        lockOptions(options, signal),
      ),
    );
  }
  private async acquire(
    rejected: CodexCredentialSnapshot | undefined,
    options: CodexAuthOptions,
    failed: () => boolean,
  ): Promise<CodexCredentialSnapshot> {
    // Before dispatch, cancellation is recoverable (for example a lock wait).
    // Once OAuth starts, an interrupted/draining result may have rotated tokens:
    // never turn that uncertain outcome into a fresh-deadline refresh retry.
    let dispatched = false;
    return operation(options, async (signal, check) => {
      const observed = rejected ?? this.#store.readSnapshot({ allowUnlinked: true });
      return withCodexAuthLock(
        this.#store,
        async (locked) => {
          check();
          if (failed()) throw new Error(CODEX_LOGIN_EXPIRED);
          const current = locked.snapshot();
          if (!current) throw new Error(CODEX_LOGIN_EXPIRED);
          // Coalesce a newer login/refresh even near expiry, but never reuse an expired winner.
          if (
            observed &&
            current.generation !== observed.generation &&
            current.credentials.expires > this.#now()
          )
            return current;
          if (!rejected && current.credentials.expires > this.#now() + 300_000) return current;
          check();
          dispatched = true;
          try {
            const credentials = validateCodexCredentials(
              await this.#oauth({
                ...options,
                signal,
                operation: "refresh",
                credentials: current.credentials,
              }),
            );
            if (credentials.expires <= this.#now()) throw new Error(CODEX_LOGIN_EXPIRED);
            check();
            locked.write(credentials);
            check();
            const committed = locked.snapshot();
            if (!committed) throw new Error(CODEX_LOGIN_EXPIRED);
            return committed;
          } catch {
            check();
            throw new Error(CODEX_LOGIN_EXPIRED);
          }
        },
        lockOptions(options, signal),
      );
    }).catch((error: unknown) => {
      // operation() and the worker supervisor can replace a failure with cancellation
      // while draining. Dispatch provenance must survive both of those races.
      if (dispatched) throw new Error(CODEX_LOGIN_EXPIRED);
      throw error;
    });
  }
}

type AcquireCredentials = (
  rejected: CodexCredentialSnapshot | undefined,
  options: CodexAuthOptions,
  failed: () => boolean,
) => Promise<CodexCredentialSnapshot>;
/** One instance per runner task, shared by retries/continuations/finalization, not per request. */
export class CodexAuthTask {
  #reactiveUsed = false;
  #failed = false;
  readonly #acquire: AcquireCredentials;
  constructor(acquire: AcquireCredentials) {
    this.#acquire = acquire;
  }
  get reactiveRefreshUsed(): boolean {
    return this.#reactiveUsed;
  }
  acquire(options: CodexAuthOptions = {}): Promise<CodexCredentialSnapshot> {
    return this.run(undefined, options);
  }
  rejected(
    credentials: CodexCredentialSnapshot,
    options: CodexAuthOptions = {},
  ): Promise<CodexCredentialSnapshot> {
    if (this.#reactiveUsed) {
      this.#failed = true;
      return Promise.reject(new Error(CODEX_LOGIN_EXPIRED));
    }
    this.#reactiveUsed = true;
    return this.run(credentials, options);
  }
  private async run(
    rejected: CodexCredentialSnapshot | undefined,
    options: CodexAuthOptions,
  ): Promise<CodexCredentialSnapshot> {
    if (this.#failed) throw new Error(CODEX_LOGIN_EXPIRED);
    try {
      return await this.#acquire(rejected, options, () => this.#failed);
    } catch (error) {
      if (!(error instanceof CodexAuthInterruptedError)) this.#failed = true;
      throw error;
    }
  }
}
