import { CODEX_SDK_VERSION, assertCodexCallbackHost } from "./codex-capabilities.ts";
/** Types and functions come only from the SDK's public OAuth subpath. */
export type CodexOAuthSdk = Pick<
  typeof import("@mariozechner/pi-ai/oauth"),
  "loginOpenAICodex" | "refreshOpenAICodexToken"
>;
// Captured before SDK import; never overwrite parent fetch.
export const nativeCodexFetch = globalThis.fetch;
export async function loadCodexOAuthSdk(): Promise<CodexOAuthSdk> {
  assertCodexCallbackHost();
  return await import("@mariozechner/pi-ai/oauth");
}
/** Import/registry inspection only: no login, refresh, environment auth or request. */
export async function inspectCodexSdk() {
  const oauth = await loadCodexOAuthSdk();
  const provider = await import("@mariozechner/pi-ai/oauth");
  const transport = await import("@mariozechner/pi-ai/openai-codex-responses");
  if (typeof transport.streamOpenAICodexResponses !== "function")
    throw new Error("Codex transport SDK export unavailable");
  if (
    typeof oauth.loginOpenAICodex !== "function" ||
    typeof oauth.refreshOpenAICodexToken !== "function" ||
    !provider.getOAuthProvider("openai-codex")
  )
    throw new Error("Codex OAuth SDK exports unavailable");
  return { version: CODEX_SDK_VERSION, oauth: true as const, providers: ["openai-codex"] };
}
