import type { Context, Model } from "@mariozechner/pi-ai";
export function streamOpenAICodexResponses(
  model: Model<"openai-codex-responses">,
  context: Context,
  options: { onPayload: (v: unknown) => unknown; apiKey: string; sessionId: string },
) {
  return (async function* () {
    const body = options.onPayload({
      model: model.id,
      instructions: context.systemPrompt,
      tools: [],
      input: [],
      stream: true,
      store: false,
      prompt_cache_key: options.sessionId,
    });
    await (
      await fetch("https://chatgpt.com/backend-api/codex/responses", {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.apiKey}`,
          accept: "text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      })
    ).text();
    yield {
      type: "done",
      message: {
        role: "assistant",
        api: "openai-codex-responses",
        provider: "openai-codex",
        model: model.id,
        content: [{ type: "text", text: "OK" }],
        stopReason: "stop",
        timestamp: 1,
        usage: {
          input: 10,
          output: 2,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 12,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      },
    };
  })();
}
