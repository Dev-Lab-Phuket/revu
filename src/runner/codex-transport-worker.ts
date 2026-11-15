import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { CodexTransportError, codexProtocolFailure, emptyCodexUsage } from "./codex-raw-response.ts";
import { CodexRetainedResponse } from "./codex-retained-response.ts";
import { nativeCodexFetch } from "./codex-sdk.ts";
import { assertCodexResponseSecrets, codexDerivedAccount, codexSecretForms } from "./codex-secrets.ts";
import {
  type CodexInferenceMessage,
  decodeInferenceRequest,
  encodeInferenceMessage,
} from "./codex-worker-protocol.ts";
import { createCodexFetch, encodeCodexRequest, projectCodexMessage } from "./openai-codex.ts";

/** No parent/global interception and no runtime SDK-path switch. */
async function run() {
  const controller = new AbortController();
  let sent = false;
  const send = (message: CodexInferenceMessage) => {
    if (sent) return;
    try {
      const encoded = encodeInferenceMessage(message);
      parentPort?.postMessage(encoded);
      sent = true;
    } catch (error) {
      throw codexProtocolFailure(error, "worker-ipc", usage);
    }
  };
  let usage = emptyCodexUsage();
  const fail = (value: unknown) => {
    const error =
      value instanceof CodexTransportError
        ? value
        : controller.signal.aborted
          ? new CodexTransportError("abort", usage)
          : codexProtocolFailure(value, "worker-bootstrap", usage);
    // Resolve the supervisor independently of any SDK retry sleep or friendly error.
    send({
      kind: "failure",
      code: error.code,
      usage: error.usage,
      status: error.status,
      retryAfterMs: error.retryAfterMs,
      resetAt: error.resetAt,
      ...(error.protocolOrigin ? { protocolOrigin: error.protocolOrigin } : {}),
      ...(error.protocolEvent ? { protocolEvent: error.protocolEvent } : {}),
    });
    controller.abort();
  };
  try {
    const request = decodeInferenceRequest(workerData.request);
    // The SDK derives this header even without credential metadata. Retain both
    // identities locally so backend echoes cannot cross the success IPC boundary.
    const derivedAccount = codexDerivedAccount(request.accessToken);
    if (!derivedAccount) throw codexProtocolFailure(undefined, "worker-bootstrap", usage);
    request.accountId ??= derivedAccount;
    const guarded = createCodexFetch(
      request,
      nativeCodexFetch,
      controller.signal,
      fail,
      (measured) => {
        usage = measured;
        parentPort?.postMessage(encodeInferenceMessage({ kind: "usage", usage }));
      },
      () => {
        parentPort?.postMessage(encodeInferenceMessage({ kind: "dispatch" }));
      },
    );
    globalThis.fetch = guarded.fetch;
    const { streamOpenAICodexResponses } = await import("@mariozechner/pi-ai/openai-codex-responses").catch(
      (error) => {
        throw codexProtocolFailure(error, "sdk-import", usage);
      },
    );
    const encoded = encodeCodexRequest(request);
    let message: unknown;
    try {
      const stream = streamOpenAICodexResponses(encoded.model, encoded.context, {
        ...encoded.options,
        signal: controller.signal,
      });
      const retained = new CodexRetainedResponse();
      for await (const event of stream) {
        if (sent) return;
        usage = guarded.raw.usage;
        retained.validate(event, usage);
        if (event.type === "error") throw codexProtocolFailure(undefined, "sdk-event", usage);
        if (event.type === "done") message = event.message;
      }
    } catch (error) {
      throw codexProtocolFailure(error, "sdk-event", usage);
    }
    if (sent) return;
    if (!guarded.raw.complete || !message) throw codexProtocolFailure(undefined, "sdk-message", usage);
    const projected = projectCodexMessage(
      message,
      request.tools.map((t) => t.name),
    );
    assertCodexResponseSecrets(
      projected,
      codexSecretForms([request.accessToken, request.accountId, derivedAccount]),
      usage,
    );
    send({ kind: "success", message: projected, usage: guarded.raw.usage });
  } catch (error) {
    fail(error);
  }
}
if (!isMainThread && workerData?.entry === "revu-codex-inference") void run();
