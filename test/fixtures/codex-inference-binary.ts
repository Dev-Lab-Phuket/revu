import { isolatedCodexInference } from "../../src/runner/codex-isolation.ts";
import type { CodexInferenceRequest } from "../../src/runner/codex-worker-protocol.ts";

const mode = process.argv[2] ?? "ok";
const account =
  mode === "account-signature-backslash"
    ? "acct\\private"
    : mode === "account-signature-quote"
      ? 'acct"private'
      : "fake-account";
const token = `header.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: account } }))}.signature`;
const request: CodexInferenceRequest = {
  model: "gpt-5.4",
  instructions: mode,
  messages: [],
  tools: [
    {
      name: "read_file",
      description: "read",
      parameters: { type: "object", properties: { path: { type: "string" } }, additionalProperties: false },
    },
  ],
  accessToken: token,
  sessionId: "run-model-variant",
  toolChoice: "auto",
};
// Parent-only fake GitHub/API fetch; worker interception must not change it.
const parent = globalThis.fetch;
globalThis.fetch = (async () => new Response("parent-only")) as unknown as typeof fetch;
try {
  const pending = isolatedCodexInference(request, { timeoutMs: mode === "hang" ? 1500 : 5000 });
  const unrelated = await (await fetch("https://github.invalid/offline")).text();
  if (unrelated !== "parent-only") throw new Error("parent interception");
  let result = await pending;
  if (mode === "ok") {
    request.messages = [
      result.message,
      {
        role: "toolResult",
        toolCallId: "call_1|fc_1",
        toolName: "read_file",
        content: [{ type: "text", text: "read result" }],
        isError: false,
        timestamp: 1,
      },
    ];
    request.toolChoice = "none";
    result = await isolatedCodexInference(request, { timeoutMs: 5000 });
  }
  console.log(JSON.stringify(result));
} catch (error) {
  console.log(JSON.stringify(error));
} finally {
  globalThis.fetch = parent;
}
