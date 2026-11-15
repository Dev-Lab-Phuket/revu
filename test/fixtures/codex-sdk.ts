import { createServer } from "node:http";
import { workerData } from "node:worker_threads";
import type { CodexOAuthSdk } from "../../src/runner/codex-sdk.ts";
export const CANARY = "secret-code-pkce-state-token";
const token = "https://auth.openai.com/oauth/token";
let scenario = "ok";
let calls = 0;
export const nativeCodexFetch = (async (_input: unknown, init?: RequestInit) => {
  calls++;
  if (init?.redirect !== "manual") throw new Error(CANARY);
  if (scenario.startsWith("redirect"))
    return new Response(CANARY, {
      status: Number(scenario.slice(8)),
      headers: { location: `https://evil.invalid/${CANARY}` },
    });
  if (scenario.startsWith("oversize"))
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(65_537));
        },
        cancel() {
          process.stdout.write("reader-cancelled");
        },
      }),
      { status: scenario === "oversize-error" ? 400 : 200 },
    );
  return new Response(
    JSON.stringify({
      access: "fake-access",
      refresh: "fake-rotated",
      expires: 123456789,
      accountId: "fake-account",
    }),
    { status: scenario === "error" ? 400 : 200 },
  );
}) as typeof fetch;
async function perform(mode: string) {
  scenario = mode;
  console.log(CANARY);
  console.error(CANARY);
  if (mode === "throw") throw new Error(CANARY);
  if (mode === "swallow") {
    try {
      await fetch("https://evil.invalid/", { method: "POST", body: CANARY });
    } catch {}
    return { access: "fake-access", refresh: "fake-rotated", expires: 0 };
  }
  if (mode === "hang")
    return await new Promise<never>(() => {
      const server = createServer();
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (address && typeof address !== "string") process.stdout.write(`callback-port:${address.port}`);
      });
    });
  const url =
    mode === "egress"
      ? `https://evil.invalid/${CANARY}`
      : mode === "http"
        ? token.replace("https", "http")
        : token;
  const response = await fetch(url, {
    method: mode === "method" ? "GET" : "POST",
    body: mode === "method" ? undefined : CANARY,
  });
  if (!response.ok) throw new Error(await response.text());
  const result = (await response.json()) as Awaited<ReturnType<CodexOAuthSdk["refreshOpenAICodexToken"]>>;
  if (mode === "twice") await fetch(token, { method: "POST", body: CANARY });
  if (calls !== 1) throw new Error(CANARY);
  return result;
}
export async function loadCodexOAuthSdk(): Promise<CodexOAuthSdk> {
  if (workerData?.fixtureMode === "diagnostic-loader") throw new Error(CANARY);
  // Deliberately outlast the old 150/200 ms startup guesses in cleanup tests.
  if (workerData?.fixtureMode?.endsWith("slow")) await new Promise((resolve) => setTimeout(resolve, 350));
  return {
    async loginOpenAICodex(options) {
      if (workerData?.fixtureMode === "diagnostic-before-auth") throw new Error(CANARY);
      if (workerData?.fixtureMode === "diagnostic-auth-payload") {
        try {
          options.onAuth(undefined as never);
        } catch {}
        return { access: "fake", refresh: "fake", expires: 0 };
      }
      if (workerData?.fixtureMode === "diagnostic-no-auth")
        return { access: "fake", refresh: "fake", expires: 0 };
      if (workerData?.fixtureMode === "diagnostic-duplicate-auth") {
        options.onAuth({ url: "https://auth.openai.com/oauth/authorize" });
        try {
          options.onAuth({ url: "https://auth.openai.com/oauth/authorize" });
        } catch {}
        return { access: "fake", refresh: "fake", expires: 0 };
      }
      if (workerData?.fixtureMode === "diagnostic-swallow-input") {
        try {
          await options.onPrompt({ message: CANARY });
        } catch {}
        return { access: "fake-access", refresh: "fake-refresh", expires: 0 };
      }
      if (workerData?.fixtureMode === "diagnostic-after-auth") {
        options.onAuth({ url: "https://auth.openai.com/oauth/authorize" });
        throw new Error(CANARY);
      }
      if (options.originator !== "revu" || process.env.PI_OAUTH_CALLBACK_HOST !== "127.0.0.1")
        throw new Error(CANARY);
      if (workerData?.fixtureMode === "bad-origin") {
        try {
          options.onAuth({ url: `https://evil.invalid/${CANARY}` });
        } catch {}
        return { access: "fake-access", refresh: "fake-rotated", expires: 0 };
      }
      options.onAuth({ url: `https://auth.openai.com/oauth/authorize?state=${CANARY}` });
      const code = workerData?.fixtureMode?.startsWith("manual")
        ? await listeningManualInput(options, workerData.fixtureMode === "manual-shared")
        : await options.onPrompt({ message: CANARY });
      return await perform(code);
    },
    refreshOpenAICodexToken: perform,
  };
}
/** Mirrors the pinned SDK: a bound callback waits indefinitely unless manual input cancels it. */
async function listeningManualInput(
  options: Parameters<CodexOAuthSdk["loginOpenAICodex"]>[0],
  shared = false,
) {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address && typeof address !== "string") process.stdout.write(`callback-port:${address.port}`);
  try {
    let manualCode: string | undefined;
    let manualError: unknown;
    let cancelWait: () => void = () => {};
    const callback = new Promise<void>((resolve) => {
      cancelWait = resolve;
    });
    if (options.onManualCodeInput) {
      const input = options.onManualCodeInput();
      const fallback = shared ? options.onPrompt({ message: CANARY }) : input;
      const manual = Promise.all([input, fallback])
        .then(([value, other]) => {
          if (value !== other) throw new Error(CANARY);
          manualCode = value;
        })
        .catch((error) => {
          manualError = error;
        })
        .finally(() => cancelWait());
      await callback;
      await manual;
      if (manualError) throw manualError;
    } else {
      await callback;
    }
    return manualCode || (await options.onPrompt({ message: CANARY }));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
/** Public-export replacement for compiled tests: never dispatches even fake network requests. */
export async function refreshOpenAICodexToken(mode: string) {
  console.log(CANARY);
  console.error(CANARY);
  if (mode === "throw") throw new Error(CANARY);
  if (mode === "hang")
    return await new Promise<never>(() => {
      createServer().listen(0, "127.0.0.1");
    });
  return { access: "fake-access", refresh: "fake-rotated", expires: 123456789, accountId: "fake-account" };
}
export async function loginOpenAICodex(options: Parameters<CodexOAuthSdk["loginOpenAICodex"]>[0]) {
  if (options.originator !== "revu" || process.env.PI_OAUTH_CALLBACK_HOST !== "127.0.0.1")
    throw new Error(CANARY);
  options.onAuth({ url: "https://auth.openai.com/oauth/authorize?state=secret-code-pkce-state-token" });
  return await refreshOpenAICodexToken(await listeningManualInput(options));
}
export function getOAuthProvider(id: string) {
  return id === "openai-codex" ? { id } : undefined;
}
export async function inspectCodexSdk() {
  return { version: "0.73.1", oauth: true as const, providers: ["openai-codex"] };
}
