import { workerData } from "node:worker_threads";

// Capture a rejecting fetch before importing the shipped worker/SDK loader.
let networkAttempts = 0;
const denyNetwork = Object.assign(
  async () => {
    networkAttempts++;
    throw new Error("Offline startup probe refuses network");
  },
  {
    preconnect() {
      networkAttempts++;
      throw new Error("Offline startup probe refuses network");
    },
  },
) as typeof fetch;
globalThis.fetch = denyNetwork;
const { runCodexOAuthWorker } = await import("../../../src/runner/codex-oauth-worker.ts");
const { loadCodexOAuthSdk } = await import("../../../src/runner/codex-sdk.ts");
await runCodexOAuthWorker(workerData, {
  fetch: denyNetwork,
  async loadSdk() {
    // Actual public OAuth subpath and transitive imports; no real OAuth calls.
    const actual = await loadCodexOAuthSdk();
    if (
      typeof actual.loginOpenAICodex !== "function" ||
      typeof actual.refreshOpenAICodexToken !== "function" ||
      networkAttempts !== 0
    )
      throw new Error("Offline SDK import preflight failed");
    return {
      async loginOpenAICodex(options) {
        options.onAuth({ url: "https://auth.openai.com/oauth/authorize?state=offline-fake-state" });
        const code = await options.onManualCodeInput?.();
        if (code !== "offline-fake-code" || networkAttempts !== 0)
          throw new Error("Offline stub preflight failed");
        return {
          access: "offline-fake-access",
          refresh: "offline-fake-refresh",
          accountId: "offline-fake-account",
          expires: 1_800_000_000_000,
        };
      },
      async refreshOpenAICodexToken() {
        throw new Error("Offline startup probe refuses refresh");
      },
    };
  },
});
