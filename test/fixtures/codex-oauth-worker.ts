import { parentPort, workerData } from "node:worker_threads";
import { runCodexOAuthWorker } from "../../src/runner/codex-oauth-worker.ts";
import { encodeWorkerMessage } from "../../src/runner/codex-worker-protocol.ts";
import { loadCodexOAuthSdk, nativeCodexFetch } from "./codex-sdk.ts";

if (workerData.fixtureMode?.startsWith("diagnostic-frame:")) {
  parentPort?.postMessage(
    JSON.stringify({ kind: "error", reason: workerData.fixtureMode.slice("diagnostic-frame:".length) }),
  );
} else if (workerData.fixtureMode === "diagnostic-extra") {
  parentPort?.postMessage(
    JSON.stringify({ kind: "error", reason: "sdk-initialization", cause: "secret-code-pkce-state-token" }),
  );
} else if (workerData.fixtureMode === "diagnostic-result-order") {
  parentPort?.postMessage(
    encodeWorkerMessage({ kind: "result", credentials: { access: "fake", refresh: "fake", expires: 0 } }),
  );
} else if (workerData.fixtureMode === "diagnostic-order") {
  parentPort?.postMessage(encodeWorkerMessage({ kind: "prompt" }));
} else if (workerData.fixtureMode === "diagnostic-crash") {
  throw new Error("secret-code-pkce-state-token");
} else if (workerData.fixtureMode === "inspection") {
  // Prove the stub branch ran, rather than falling through to real SDK inspection.
  Atomics.store(new Int32Array(workerData.inspectionStub), 0, 1);
  parentPort?.postMessage(
    encodeWorkerMessage({
      kind: "inspection",
      version: "0.73.1",
      oauth: true,
      providers: ["openai-codex"],
    }),
  );
} else if (workerData.fixtureMode === "ipc-boundary" || workerData.fixtureMode === "ipc-oversize") {
  const json = JSON.stringify({
    kind: "result",
    credentials: { access: "fake-access-é", refresh: "fake-refresh", expires: 0 },
  });
  const bytes = workerData.fixtureMode === "ipc-boundary" ? 32768 : 32769;
  // Both frames are schema-valid; only the per-message byte bound may refuse the excess.
  parentPort?.postMessage(json + " ".repeat(bytes - Buffer.byteLength(json)));
} else if (workerData.fixtureMode === "ipc-invalid")
  parentPort?.postMessage({ kind: "error", reason: "secret-code-pkce-state-token" });
else await runCodexOAuthWorker(workerData, { loadSdk: loadCodexOAuthSdk, fetch: nativeCodexFetch });
