import { Worker } from "node:worker_threads";
import { CodexTransportError, codexProtocolFailure, emptyCodexUsage } from "./codex-raw-response.ts";
import {
  type CodexInferenceMessage,
  type CodexInferenceRequest,
  decodeInferenceMessage,
  encodeInferenceRequest,
} from "./codex-worker-protocol.ts";
import { MAX_RESPONSE_BYTES } from "./transport.ts";
export interface CodexInferenceWorkerData {
  entry: "revu-codex-inference";
  request: string;
}
export interface CodexInferenceIsolationDeps {
  createWorker?: (data: CodexInferenceWorkerData) => Worker;
}
export async function isolatedCodexInference(
  request: CodexInferenceRequest,
  options: { signal?: AbortSignal; deadline?: number; timeoutMs?: number; onDispatch?: () => void } = {},
  deps: CodexInferenceIsolationDeps = {},
): Promise<Extract<CodexInferenceMessage, { kind: "success" }>> {
  if (options.signal?.aborted) throw new CodexTransportError("abort");
  const startedAt = Date.now();
  // The caller composes request cancellation with the task deadline. Only
  // standalone calls without either deadline use the five-minute default.
  const timeout = Math.min(
    options.timeoutMs ?? (options.deadline === undefined ? 300000 : Number.POSITIVE_INFINITY),
    (options.deadline ?? Number.POSITIVE_INFINITY) - startedAt,
  );
  if (!Number.isFinite(timeout) || timeout <= 0) throw new CodexTransportError("abort");
  const expiresAt = startedAt + timeout;
  let encoded: string;
  try {
    encoded = encodeInferenceRequest(request);
  } catch {
    throw new CodexTransportError("policy");
  }
  if (options.signal?.aborted || Date.now() >= expiresAt) throw new CodexTransportError("abort");
  const data: CodexInferenceWorkerData = { entry: "revu-codex-inference", request: encoded };
  let worker: Worker;
  try {
    worker =
      deps.createWorker?.(data) ??
      new Worker(
        new URL(
          import.meta.url.includes("/$bunfs/")
            ? "./src/runner/codex-transport-worker.ts"
            : "./codex-transport-worker.ts",
          import.meta.url,
        ),
        { workerData: data, stdout: true, stderr: true },
      );
  } catch {
    throw codexProtocolFailure(undefined, "worker-start");
  }
  const discard = () => {};
  worker.stdout?.on("data", discard);
  worker.stderr?.on("data", discard);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort = () => {};
  let usage = emptyCodexUsage();
  let result: Extract<CodexInferenceMessage, { kind: "success" }>;
  try {
    result = await new Promise<Extract<CodexInferenceMessage, { kind: "success" }>>((resolve, reject) => {
      let finished = false;
      let bytes = 0;
      let dispatched = false;
      const fail = (error = codexProtocolFailure(undefined, "worker-ipc", usage)) => {
        if (!finished) {
          finished = true;
          reject(error);
        }
      };
      abort = () => fail(new CodexTransportError("abort", usage));
      options.signal?.addEventListener("abort", abort, { once: true });
      timer = setTimeout(abort, Math.max(0, expiresAt - Date.now()));
      worker.once("error", () => fail());
      worker.once("exit", () => fail());
      worker.on("message", (value: unknown) => {
        if (finished) return;
        if (Date.now() >= expiresAt) {
          abort();
          return;
        }
        try {
          if (typeof value !== "string") throw new Error("protocol");
          bytes += Buffer.byteLength(value);
          if (bytes > MAX_RESPONSE_BYTES) throw new Error("protocol");
          const message = decodeInferenceMessage(value);
          if (message.kind === "dispatch") {
            if (dispatched) throw new Error("protocol");
            dispatched = true;
            options.onDispatch?.();
            return;
          }
          usage = message.usage;
          if (message.kind === "failure")
            fail(
              new CodexTransportError(
                message.code,
                usage,
                message.status,
                message.retryAfterMs,
                message.resetAt,
                message.protocolOrigin,
                message.protocolEvent,
              ),
            );
          else if (message.kind === "success") {
            finished = true;
            resolve(message);
          }
        } catch {
          fail();
        }
      });
      if (options.signal?.aborted || Date.now() >= expiresAt) abort();
    });
    if (options.signal?.aborted || Date.now() >= expiresAt) throw new CodexTransportError("abort", usage);
  } finally {
    clearTimeout(timer);
    try {
      await worker.terminate();
    } finally {
      options.signal?.removeEventListener("abort", abort);
      worker.removeAllListeners();
      worker.stdout?.removeListener("data", discard);
      worker.stderr?.removeListener("data", discard);
    }
  }
  if (options.signal?.aborted || Date.now() >= expiresAt) throw new CodexTransportError("abort", usage);
  return result;
}

import { assertCodexCallbackHost } from "./codex-capabilities.ts";
import type { CodexCredentials } from "./codex-credentials.ts";
import {
  CODEX_IPC_TOTAL_BYTES,
  type CodexWorkerMessage,
  type CodexWorkerRequest,
  decodeWorkerMessage,
  encodeWorkerMessage,
  encodeWorkerRequest,
} from "./codex-worker-protocol.ts";

/** Closed, login-only failure steps; never retain a raw cause or SDK message. */
export type CodexLoginFailureCategory =
  | Exclude<Extract<CodexWorkerMessage, { kind: "error" }>["reason"], "failed">
  | "worker-start"
  | "browser-handoff"
  | "owner-input"
  | "protocol"
  | "timeout"
  | "store-lock"
  | "storage-save";
export class CodexLoginFailure extends Error {
  constructor(readonly category: CodexLoginFailureCategory) {
    super(category === "timeout" ? "Codex OAuth login timed out" : "Codex OAuth login failed");
    this.name = "CodexLoginFailure";
  }
}

/** Cancellation is control flow, not an optional SDK availability failure. */
export class CodexOAuthCancelled extends Error {
  readonly exitCode: number;
  constructor(signal: "SIGINT" | "SIGTERM" = "SIGINT") {
    super("Codex OAuth cancelled");
    this.name = "CodexOAuthCancelled";
    this.exitCode = signal === "SIGTERM" ? 143 : 130;
  }
}

/** Only the explicit owner UI may handle URLs/codes; it must release input/browser resources on abort. */
export interface CodexOAuthUI {
  interactive: true;
  authorize(url: string, options: { signal: AbortSignal }): void | Promise<void>;
  readCode(options: { hidden: true; signal: AbortSignal }): Promise<string>;
}
export interface CodexOAuthOptions {
  operation: "login" | "refresh";
  credentials?: CodexCredentials;
  ui?: CodexOAuthUI;
  signal?: AbortSignal;
  /** Absolute epoch milliseconds, includes worker startup/UI time. */
  deadline?: number;
  /** May shorten, never extend, production limits. */
  timeoutMs?: number;
}
export interface CodexWorkerData {
  entry: "revu-codex-oauth";
  request: string;
}
export interface CodexIsolationDeps {
  createWorker?: (data: CodexWorkerData) => Worker;
}
export async function isolatedCodexOAuth(
  options: CodexOAuthOptions,
  deps: CodexIsolationDeps = {},
): Promise<CodexCredentials> {
  if (options.operation === "login" && options.ui?.interactive !== true)
    throw new Error("Codex OAuth login requires explicit interactive owner UI");
  const request: CodexWorkerRequest =
    options.operation === "login"
      ? { operation: "login" }
      : { operation: "refresh", credentials: options.credentials as CodexCredentials };
  const result = await supervise(request, options, deps);
  // Abort may arrive after result acceptance while termination is still draining.
  if (options.signal?.aborted) throw new CodexOAuthCancelled();
  if (result.kind !== "result") throw new Error("Codex OAuth worker failed");
  return result.credentials;
}
export async function inspectIsolatedCodexSdk(deps: CodexIsolationDeps = {}) {
  const result = await supervise({ operation: "inspect" }, {}, deps);
  if (result.kind !== "inspection") throw new Error("Codex OAuth SDK inspection failed");
  const { kind: _, ...inspection } = result;
  return inspection;
}
async function supervise(
  request: CodexWorkerRequest,
  options: Omit<CodexOAuthOptions, "operation">,
  deps: CodexIsolationDeps,
): Promise<CodexWorkerMessage> {
  const login = request.operation === "login";
  try {
    assertCodexCallbackHost();
  } catch (error) {
    if (login) throw new CodexLoginFailure("callback-host");
    throw error;
  }
  const maximum = request.operation === "login" ? 300_000 : 60_000;
  if (
    (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) ||
    (options.deadline !== undefined && !Number.isFinite(options.deadline))
  )
    throw login ? new CodexLoginFailure("timeout") : new Error("Codex OAuth invalid deadline");
  const startedAt = Date.now();
  const timeout = Math.min(
    maximum,
    options.timeoutMs ?? maximum,
    (options.deadline ?? Number.POSITIVE_INFINITY) - startedAt,
  );
  const expiresAt = startedAt + timeout;
  if (options.signal?.aborted) throw new CodexOAuthCancelled();
  if (timeout <= 0) throw login ? new CodexLoginFailure("timeout") : new Error("Codex OAuth timed out");
  const data: CodexWorkerData = { entry: "revu-codex-oauth", request: encodeWorkerRequest(request) };
  let worker: Worker;
  try {
    worker =
      deps.createWorker?.(data) ??
      new Worker(
        new URL(
          import.meta.url.includes("/$bunfs/")
            ? "./src/runner/codex-oauth-worker.ts"
            : "./codex-oauth-worker.ts",
          import.meta.url,
        ),
        { workerData: data, stdout: true, stderr: true },
      );
  } catch {
    throw login
      ? new CodexLoginFailure("worker-start")
      : new Error("Codex OAuth worker unavailable; rebuild revu with the embedded SDK");
  }
  const uiController = new AbortController();
  const discard = () => {};
  worker.stdout?.on("data", discard);
  worker.stderr?.on("data", discard);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancellation: CodexOAuthCancelled | undefined;
  let cancel = (_signal: "SIGINT" | "SIGTERM" = "SIGINT") => {};
  const interrupt = () => cancel("SIGINT");
  const terminate = () => cancel("SIGTERM");
  const abort = () => cancel();
  let result: CodexWorkerMessage | undefined;
  let failure: unknown;
  let drainFailure: { error: unknown } | undefined;
  try {
    result = await new Promise<CodexWorkerMessage>((resolve, reject) => {
      let finished = false;
      let authSeen = false;
      let promptSeen = false;
      let bytes = 0;
      const finish = (
        result?: CodexWorkerMessage,
        reason = "failed",
        category: CodexLoginFailureCategory = "protocol",
      ) => {
        if (finished) return;
        finished = true;
        uiController.abort();
        if (result) resolve(result);
        else
          reject(
            cancellation ??
              (login
                ? new CodexLoginFailure(reason === "timed out" ? "timeout" : category)
                : new Error(`Codex OAuth ${reason}`)),
          );
      };
      cancel = (signal = "SIGINT") => {
        cancellation ??= new CodexOAuthCancelled(signal);
        finish(undefined, "cancelled");
      };
      options.signal?.addEventListener("abort", abort, { once: true });
      process.on("SIGINT", interrupt);
      process.on("SIGTERM", terminate);
      timer = setTimeout(() => finish(undefined, "timed out"), Math.max(0, expiresAt - Date.now()));
      worker.once("error", () => finish());
      worker.once("exit", () => finish());
      worker.on("message", (raw: unknown) => {
        if (finished) return;
        if (Date.now() >= expiresAt) {
          finish(undefined, "timed out");
          return;
        }
        try {
          if (typeof raw !== "string") throw new Error("protocol");
          bytes += Buffer.byteLength(raw);
          if (bytes > CODEX_IPC_TOTAL_BYTES) throw new Error("protocol");
          const message = decodeWorkerMessage(raw);
          if (message.kind === "auth") {
            if (request.operation !== "login" || authSeen || !options.ui) throw new Error("protocol");
            authSeen = true;
            // Awaiting a UI callback must not hold timeout/cancellation completion hostage.
            void Promise.resolve()
              .then(() => {
                if (!finished) return options.ui?.authorize(message.url, { signal: uiController.signal });
              })
              .catch(() => finish(undefined, "failed", "browser-handoff"));
          } else if (message.kind === "prompt") {
            if (request.operation !== "login" || !authSeen || promptSeen || !options.ui)
              throw new Error("protocol");
            promptSeen = true;
            void Promise.resolve()
              .then(() => {
                if (!finished) return options.ui?.readCode({ hidden: true, signal: uiController.signal });
              })
              .then((value) => {
                if (!finished) worker.postMessage(encodeWorkerMessage({ kind: "code", value }));
              })
              .catch(() => finish(undefined, "failed", "owner-input"));
          } else if (message.kind === "result" && request.operation !== "inspect") {
            if (login && !authSeen) throw new Error("protocol");
            finish(message);
          } else if (message.kind === "inspection" && request.operation === "inspect") finish(message);
          else if (login && message.kind === "error")
            finish(undefined, "failed", message.reason === "failed" ? "protocol" : message.reason);
          else finish();
        } catch {
          finish();
        }
      });
      if (options.signal?.aborted) cancel();
      else if (Date.now() >= expiresAt) finish(undefined, "timed out");
    });
  } catch (error) {
    failure = error;
  } finally {
    clearTimeout(timer);
    uiController.abort();
    // Keep cancellation handlers installed while termination drains, including
    // after result acceptance; cancellation must still stop the caller.
    try {
      await worker.terminate();
    } catch (error) {
      if (!login) drainFailure = { error };
      else {
        // A drain failure must not replace the first classified outcome or cancellation.
        failure ??= new CodexLoginFailure("protocol");
        result = undefined;
      }
    } finally {
      options.signal?.removeEventListener("abort", abort);
      process.removeListener("SIGINT", interrupt);
      process.removeListener("SIGTERM", terminate);
      worker.removeAllListeners();
      worker.stdout?.removeListener("data", discard);
      worker.stderr?.removeListener("data", discard);
    }
  }
  if (drainFailure) throw drainFailure.error;
  if (cancellation) throw cancellation;
  if (!result) throw failure;
  return result;
}
