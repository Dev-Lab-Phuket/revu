import { homedir } from "node:os";
import { Worker } from "node:worker_threads";
import type { OAuthCredentials } from "@mariozechner/pi-ai/oauth";
import { atomicAuth, validateAuth } from "./auth.ts";
import { record } from "./evidence.ts";
import { runtimeVersions } from "./runtime.ts";

/** Dependency-only seam; never selected by CLI flags or environment. */
export async function isolatedOAuth(
  args: string[],
  output: (text: string) => void,
  deps: {
    createWorker?: (data: { kind: "revu-g1-oauth"; args: string[]; home?: string }) => Worker;
    timeoutMs?: number;
    home?: string;
    persistAuth?: (path: string, credentials: OAuthCredentials) => Promise<void>;
  } = {},
): Promise<number> {
  let sdkSource: "installed" | "injected" | "not-loaded" = "not-loaded";
  let diagnostic = "Integration probe incomplete; SDK/auth details omitted for credential safety.";
  const workerData = {
    kind: "revu-g1-oauth" as const,
    args,
    ...(deps.home !== undefined ? { home: deps.home } : {}),
  };
  const worker =
    deps.createWorker?.(workerData) ??
    new Worker(new URL("../check-openai-codex.ts", import.meta.url), {
      workerData,
      stdout: true,
      stderr: true,
    });
  // No credential-bearing temporary file is ever created in the terminable worker.
  worker.stdout?.on("data", () => undefined);
  worker.stderr?.on("data", () => undefined);
  let abort: () => void = () => undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let outputBytes = 0;
  try {
    return await new Promise<number>((resolve) => {
      let finished = false;
      let persisting = false;
      let persistenceSeen = false;
      let deferredCode: number | undefined;
      const finish = (code: number) => {
        if (persisting) {
          deferredCode ??= code;
          return;
        }
        if (!finished) {
          finished = true;
          if (code !== 0 && outputBytes === 0) {
            void runtimeVersions(sdkSource).then((runtime) => {
              output(JSON.stringify({ diagnostic, runtime }));
              resolve(code);
            });
          } else resolve(code);
        }
      };
      const timeout = () => {
        diagnostic = args.includes("--login") ? "login timed out" : "refresh timed out";
        finish(2);
      };
      abort = () => finish(130);
      process.on("SIGINT", abort);
      process.on("SIGTERM", abort);
      timer = setTimeout(timeout, deps.timeoutMs ?? (args.includes("--login") ? 300_000 : 60_000));
      worker.once("error", () => finish(2));
      worker.once("exit", () => finish(2));
      worker.on("message", async (message: unknown) => {
        if (finished) return;
        const result = record(message);
        if (result.kind === "sdk-loaded") {
          sdkSource = deps.createWorker ? "injected" : "installed";
          return;
        }
        if (result.kind === "persist") {
          if (persistenceSeen) {
            finish(2);
            return;
          }
          persistenceSeen = true;
          persisting = true;
          clearTimeout(timer);
          // Signals defer termination until the parent-owned atomic write settles.
          // No worker kill can interrupt rename or strand a credential temp file.
          try {
            const path = args[args.indexOf("--auth-file") + 1];
            if (!args.includes("--auth-file") || !path) throw new Error("missing owned path");
            const credentials = validateAuth(result.credentials);
            await (
              deps.persistAuth ??
              ((path, credentials) => atomicAuth(path, credentials, deps.home ?? homedir()))
            )(path, credentials);
            worker.postMessage({ persisted: true });
          } catch {
            deferredCode = 2;
          } finally {
            persisting = false;
            if (deferredCode !== undefined) finish(deferredCode);
            else timer = setTimeout(() => finish(2), 60_000);
          }
          return;
        }
        if (typeof result.output === "string") {
          outputBytes += Buffer.byteLength(result.output);
          if (outputBytes > 65_536) {
            finish(2);
            return;
          }
          output(result.output);
        }
        if (result.code === 0 || result.code === 2 || result.code === 130) finish(result.code);
      });
    });
  } finally {
    clearTimeout(timer);
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
    await worker.terminate();
  }
}
