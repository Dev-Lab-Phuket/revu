import type { Context, Model } from "@mariozechner/pi-ai";
/** Retry-emulating SDK: a native failure must bypass this hour-long sleep. */
export function streamOpenAICodexResponses(
  model: Model<"openai-codex-responses">,
  context: Context,
  options: { onPayload: (v: unknown) => unknown; apiKey: string; sessionId: string },
) {
  return (async function* () {
    const body = options.onPayload({
      model: model.id,
      instructions: context.systemPrompt,
      tools: context.tools?.map((t) => ({
        type: "function",
        name: t.name,
        description: t.description,
        parameters: t.parameters,
        strict: null,
      })),
      input: [],
      stream: true,
      store: false,
      prompt_cache_key: options.sessionId,
      tool_choice: "auto",
    });
    try {
      await fetch("https://chatgpt.com/backend-api/codex/responses", {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.apiKey}`,
          accept: "text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 3600000));
    }
    await fetch("https://chatgpt.com/backend-api/codex/responses", {
      method: "POST",
      headers: {
        authorization: `Bearer ${options.apiKey}`,
        accept: "text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    yield { type: "done" };
  })();
}
