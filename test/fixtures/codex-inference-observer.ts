import { streamOpenAICodexResponses as realStream } from "@mariozechner/pi-ai/openai-codex-responses";
import { decoderAccumulated } from "./codex-inference-native.ts";
// Test-build-only wrapper: observe actual pinned decoder state, not raw frame delivery.
export function streamOpenAICodexResponses(...args: Parameters<typeof realStream>) {
  const stream = realStream(...args);
  return {
    async *[Symbol.asyncIterator]() {
      for await (const event of stream) {
        if (
          event.type === "toolcall_end" &&
          event.toolCall.arguments.path === "README.md" &&
          event.partial.content.some((part) => part.type === "toolCall" && part.id === "call_1|fc_1")
        )
          decoderAccumulated();
        yield event;
      }
    },
  };
}
