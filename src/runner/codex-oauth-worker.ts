import { isMainThread, parentPort, workerData } from "node:worker_threads";
import {
  assertCodexAuthorizationUrl,
  assertCodexCallbackHost,
  createOAuthFetch,
} from "./codex-capabilities.ts";
import { validateCodexCredentials } from "./codex-credentials.ts";
import { type CodexOAuthSdk, inspectCodexSdk, loadCodexOAuthSdk, nativeCodexFetch } from "./codex-sdk.ts";
import {
  type CodexWorkerMessage,
  decodeWorkerMessage,
  decodeWorkerRequest,
  encodeWorkerMessage,
} from "./codex-worker-protocol.ts";

/** Injection is code-owned and used by offline fixtures only, never flags/environment/paths. */
export async function runCodexOAuthWorker(
  data: { request: unknown },
  deps: { loadSdk?: () => Promise<CodexOAuthSdk>; fetch?: typeof fetch } = {},
): Promise<void> {
  const port = parentPort;
  if (!port || isMainThread) throw new Error("Codex OAuth requires an isolated worker");
  let ended = false;
  let reason: Extract<CodexWorkerMessage, { kind: "error" }>["reason"] = "failed";
  const send = (value: unknown) => {
    if (!ended) port.postMessage(encodeWorkerMessage(value));
  };
  const fail = () => {
    if (!ended) {
      send({ kind: "error", reason });
      ended = true;
    }
  };
  try {
    const request = decodeWorkerRequest(data.request);
    const login = request.operation === "login";
    if (login) reason = "callback-host";
    // The SDK captures this environment value at import time.
    assertCodexCallbackHost();
    process.env.PI_OAUTH_CALLBACK_HOST = "127.0.0.1";
    globalThis.fetch = createOAuthFetch(deps.fetch ?? nativeCodexFetch, fail);
    if (request.operation === "inspect") {
      send({ kind: "inspection", ...(await inspectCodexSdk()) });
      ended = true;
      return;
    }
    if (login) reason = "sdk-initialization";
    const sdk = await (deps.loadSdk ?? loadCodexOAuthSdk)();
    let authSeen = false;
    let codeInput: Promise<string> | undefined;
    // The SDK races manual input with its callback listener and may also use onPrompt.
    // Both hooks share one hidden, bounded IPC request, including fallback after an empty input.
    const requestCode = (): Promise<string> => {
      if (!authSeen || ended) {
        if (login && !ended) reason = "authorization-handoff";
        fail();
        throw new Error("Codex OAuth refused");
      }
      codeInput ??= new Promise<string>((resolve, reject) => {
        port.once("message", (raw: unknown) => {
          try {
            const message = decodeWorkerMessage(raw);
            if (message.kind !== "code" || ended) throw new Error("protocol");
            resolve(message.value);
          } catch {
            fail();
            reject(new Error("Codex OAuth refused"));
          }
        });
        send({ kind: "prompt" });
      });
      return codeInput;
    };
    const credentials =
      request.operation === "refresh"
        ? await sdk.refreshOpenAICodexToken(request.credentials.refresh)
        : await sdk.loginOpenAICodex({
            originator: "revu",
            onAuth(info) {
              if (!ended) reason = "authorization-handoff";
              if (authSeen || ended) {
                fail();
                throw new Error("Codex OAuth refused");
              }
              authSeen = true;
              try {
                const { url } = info;
                assertCodexAuthorizationUrl(url);
                send({ kind: "auth", url });
                reason = "oauth-completion";
              } catch {
                fail();
                throw new Error("Codex OAuth refused");
              }
            },
            onPrompt: requestCode,
            onManualCodeInput: requestCode,
            // Progress strings are untrusted and can contain secrets; discard them.
            onProgress: () => {},
          });
    if (login && !authSeen) fail();
    if (!ended) send({ kind: "result", credentials: validateCodexCredentials(credentials) });
    ended = true;
  } catch {
    fail();
  }
}
if (!isMainThread && workerData?.entry === "revu-codex-oauth") await runCodexOAuthWorker(workerData);
