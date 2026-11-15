import { open, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AssistantMessageEvent, Context, Model } from "@mariozechner/pi-ai";
import type { OAuthCredentials } from "@mariozechner/pi-ai/oauth";
import type { OpenAICodexResponsesOptions } from "@mariozechner/pi-ai/openai-codex-responses";

export const PINNED_PI_AI_VERSION = "0.73.1";

export async function runtimeVersions(sdkSource: "installed" | "injected" | "not-loaded") {
  let piAiObserved: string | null = null;
  try {
    const entry = await realpath(Bun.resolveSync("@mariozechner/pi-ai", import.meta.dir));
    const file = await open(join(dirname(entry), "..", "package.json"), "r");
    try {
      const bytes = Buffer.alloc(64 * 1024 + 1);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length <= 64 * 1024) {
        const metadata = JSON.parse(bytes.subarray(0, length).toString("utf8"));
        if (metadata.name === "@mariozechner/pi-ai" && typeof metadata.version === "string")
          piAiObserved = metadata.version;
      }
    } finally {
      await file.close();
    }
  } catch {
    // Unavailable metadata is not an observed version.
  }
  return {
    piAiExpected: PINNED_PI_AI_VERSION,
    piAiObserved,
    piAiMatchesPin: piAiObserved === PINNED_PI_AI_VERSION,
    bun: typeof Bun === "undefined" ? null : Bun.version,
    sdkSource,
    versionSource:
      "installed package metadata resolved from the script; describes the SDK used only when sdkSource is installed",
  };
}
export interface ProbeSdk {
  getModels(): Model<"openai-codex-responses">[];
  login?: () => Promise<OAuthCredentials>;
  refresh?: (credentials: OAuthCredentials) => Promise<OAuthCredentials>;
  stream(
    model: Model<"openai-codex-responses">,
    context: Context,
    options: OpenAICodexResponsesOptions,
  ): AsyncIterable<AssistantMessageEvent>;
}
export interface CheckOptions {
  model: string;
  credentials: OAuthCredentials;
  signal?: AbortSignal;
  mode?: "roundtrip" | "samples" | "turn2";
  customModel?: boolean;
  /** Stub-only: real 0.73.1 reserves four hidden SSE attempts per call. */
  attemptsPerCall?: number;
  /** Stub-only override to verify insufficient-prefix evidence; CLI always uses fixed padding. */
  cachePrefix?: string;
  maxBytes?: number;
  requestMs?: number;
  onFixture?: (root: string) => void;
}
export interface QuestionRow {
  number: number;
  question: string;
  method: "source" | "hook" | "live" | "owner";
  source: string[];
  evidence: unknown;
  answer: string;
  consequence: string;
  status: "source-derived" | "observed" | "unknown" | "STOP";
}

export async function loadSdk(): Promise<ProbeSdk> {
  // BEFORE oauth module initialization captures this non-secret callback override.
  if (process.env.PI_OAUTH_CALLBACK_HOST && process.env.PI_OAUTH_CALLBACK_HOST !== "127.0.0.1")
    throw new Error("unsafe OAuth callback override");
  const registry = await import("@mariozechner/pi-ai");
  const oauth = await import("@mariozechner/pi-ai/oauth");
  const codex = await import("@mariozechner/pi-ai/openai-codex-responses");
  if (typeof oauth.loginOpenAICodex !== "function" || typeof oauth.getOAuthApiKey !== "function")
    throw new Error("missing OAuth exports");
  return {
    getModels: () => registry.getModels("openai-codex"),
    stream: codex.streamOpenAICodexResponses,
    login: () =>
      oauth.loginOpenAICodex({
        originator: "revu",
        onAuth: ({ url }) => {
          const target = new URL(url);
          if (target.origin !== "https://auth.openai.com" || target.pathname !== "/oauth/authorize")
            throw new Error("unexpected OAuth origin");
          // Owner-only browser handoff; never log the URL, state, PKCE, or code.
          const opener = process.platform === "darwin" ? "open" : "xdg-open";
          Bun.spawn([opener, url], { stdout: "ignore", stderr: "ignore" });
        },
        onPrompt: async () => {
          throw new Error("loopback login required; no code logging");
        },
      }),
    refresh: async (credentials) => {
      const result = await oauth.getOAuthApiKey("openai-codex", { "openai-codex": credentials });
      if (!result) throw new Error("refresh unavailable");
      return result.newCredentials;
    },
  };
}
