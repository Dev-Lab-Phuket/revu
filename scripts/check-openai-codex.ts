/** Manual G1.3 only; import never loads SDK or credentials. */
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { main } from "./check-openai-codex/cli.ts";
import { loadSdk } from "./check-openai-codex/runtime.ts";

export { atomicAuth, authPath, inventory, readAuth } from "./check-openai-codex/auth.ts";
export { main } from "./check-openai-codex/cli.ts";
export { questionRows, redactEvidence, summarizePayload } from "./check-openai-codex/evidence.ts";
export { isolatedOAuth } from "./check-openai-codex/oauth-isolation.ts";
export { runCheck } from "./check-openai-codex/run-check.ts";
export { PINNED_PI_AI_VERSION, runtimeVersions } from "./check-openai-codex/runtime.ts";
export type { CheckOptions, ProbeSdk, QuestionRow } from "./check-openai-codex/runtime.ts";

if (!isMainThread && workerData?.kind === "revu-g1-oauth") {
  const code = await main(workerData.args, {
    loadSdk,
    ...(typeof workerData.home === "string" ? { home: workerData.home } : {}),
    onSdkLoaded: () => parentPort?.postMessage({ kind: "sdk-loaded" }),
    persistAuth: async (_path, credentials) => {
      await new Promise<void>((resolve) => {
        parentPort?.once("message", () => resolve());
        parentPort?.postMessage({ kind: "persist", credentials });
      });
    },
    output: (output) => parentPort?.postMessage({ output }),
  });
  parentPort?.postMessage({ code });
} else if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
