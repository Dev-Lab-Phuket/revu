import { afterAll } from "bun:test";
import { rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../../src/config.ts";
import { CodexCredentialStore } from "../../src/runner/codex-credentials.ts";
import type { isolatedCodexInference } from "../../src/runner/codex-isolation.ts";
import type { CodexInferenceRequest } from "../../src/runner/codex-worker-protocol.ts";
import type { DirectRunnerOptions } from "../../src/runner/direct.ts";
import { codexFixture } from "../helpers/codex-fixture.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});
export const measuredUsage = {
  input: 7,
  cache_read: 3,
  cache_write: 0,
  output: 2,
  reasoning: 1,
  complete: false,
};
export function nativeAnswer(
  content = "[]",
  calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [],
): Awaited<ReturnType<typeof isolatedCodexInference>> {
  return {
    kind: "success",
    usage: measuredUsage,
    message: {
      role: "assistant",
      api: "openai-codex-responses",
      provider: "openai-codex",
      model: "gpt-5.4",
      timestamp: 1,
      stopReason: calls.length ? "toolUse" : "stop",
      content: [
        { type: "text", text: content, textSignature: "msg_1" },
        ...calls.map((call) => ({ type: "toolCall" as const, ...call })),
      ],
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    },
  };
}
export async function codexOptions(
  request: typeof isolatedCodexInference,
  overrides: Partial<DirectRunnerOptions> = {},
) {
  const root = codexFixture("revu-codex-contract-");
  roots.push(root);
  const store = new CodexCredentialStore({
    home: homedir(),
    authFile: join(root, "private", "auth.json"),
    repositoryRoots: [process.cwd()],
    context: { kind: "owner-local" },
  });
  await store.write({
    access: "fake-access-secret",
    refresh: "fake-refresh-secret",
    accountId: "fake-account-secret",
    expires: Date.now() + 3600000,
  });
  const config = ConfigSchema.parse({
    engine: {
      direct: {
        endpoints: {
          sub: {
            transport: "openai-codex",
            auth_file: store.path,
            model_map: { "openai/gpt": "gpt-5.4" },
            request_timeout_ms: 1000,
            reasoning_effort: true,
          },
        },
        models: { "openai/gpt": "sub" },
      },
    },
  });
  const direct = config.engine.direct;
  if (!direct) throw new Error("invalid fixture configuration");
  return {
    store,
    options: {
      endpoints: direct.endpoints,
      models: [["openai/gpt", "sub"]] as const,
      context: { kind: "owner-local" as const },
      codexRequest: request,
      ...overrides,
    },
  };
}
/** Same shared assertions and tool calls, projected only at the fixture boundary. */
export function chatFixture(
  request: NonNullable<DirectRunnerOptions["request"]>,
): typeof isolatedCodexInference {
  return async (input: CodexInferenceRequest, options) => {
    const response = await request(
      { baseUrl: "http://127.0.0.1:1" },
      {
        messages: [{ role: "system", content: input.instructions }, ...input.messages],
        tools: input.tools.map((tool) => ({ type: "function", function: tool })),
        ...(input.toolChoice === "none" ? { tool_choice: "none" } : {}),
      },
      options?.signal,
    );
    return nativeAnswer(
      response.content ?? "",
      response.tool_calls?.map((call) => ({
        id: call.id ?? "call",
        name: call.function?.name ?? "",
        arguments: JSON.parse(call.function?.arguments ?? "{}"),
      })),
    );
  };
}
