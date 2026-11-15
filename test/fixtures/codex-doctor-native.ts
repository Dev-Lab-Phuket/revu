export const nativeCodexFetch = (async (_url: unknown, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body));
  if (
    body.tools.length ||
    body.tool_choice !== "none" ||
    body.instructions !== "Reply briefly to the user." ||
    init?.redirect !== "manual"
  )
    throw new Error("PROBE_CANARY");
  const output = [
    { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "OK" }] },
  ];
  const response = {
    id: "resp_1",
    status: "completed",
    output,
    usage: { input_tokens: 10, output_tokens: 2 },
  };
  return new Response(`data: ${JSON.stringify({ type: "response.completed", response })}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}) as unknown as typeof fetch;
