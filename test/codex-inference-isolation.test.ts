import { expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { Worker } from "node:worker_threads";
import { isolatedCodexInference } from "../src/runner/codex-isolation.ts";
import { DirectRunner } from "../src/runner/direct.ts";
import { loadAgentRegistry } from "../src/runner/registry.ts";
import { normalizeToolPolicy } from "../src/tools/policy.ts";
import { codexOptions, nativeAnswer } from "./runner-contract/codex-fixture.ts";

test("DirectRunner composed request and task deadlines both support inference beyond five minutes", async () => {
  let now = Date.now();
  const { options } = await codexOptions(async (input, deadlines) => {
    return isolatedCodexInference(input, deadlines, {
      createWorker() {
        const worker = new EventEmitter() as Worker;
        worker.terminate = async () => 0;
        queueMicrotask(() => {
          now += 600000;
          worker.emit("message", JSON.stringify(nativeAnswer()));
        });
        return worker;
      },
    });
  });
  const sub = options.endpoints.sub;
  if (sub?.transport !== "openai-codex") throw new Error("missing endpoint");
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  try {
    const retries: string[] = [];
    const runner = new DirectRunner({
      ...options,
      now: () => now,
      endpoints: { sub: { ...sub, request_timeout_ms: 900000 } },
      registry: loadAgentRegistry(),
      policy: normalizeToolPolicy({ ignore: [] }),
    });
    const result = await runner.run({
      agent: "reviewer",
      model: "openai/gpt",
      prompt: "[]",
      cwd: process.cwd(),
      timeoutMs: 1200000,
      telemetry: { onRetry: (event) => retries.push(event.reason) },
    });
    expect(result.text).toBe("[]");
    expect(result.timed_out).not.toBe(true);
    expect(retries).toEqual([]);
  } finally {
    clock.mockRestore();
  }
});
test("inference honors long configured deadlines instead of a hidden five-minute cap", async () => {
  for (const explicitTimeout of [undefined, 900000]) {
    const clock = spyOn(Date, "now");
    let now = 1700000000000;
    clock.mockImplementation(() => now);
    const worker = new EventEmitter() as Worker;
    let terminated = false;
    worker.terminate = async () => {
      terminated = true;
      return 0;
    };
    try {
      const result = await isolatedCodexInference(
        request,
        { deadline: now + 1200000, ...(explicitTimeout === undefined ? {} : { timeoutMs: explicitTimeout }) },
        {
          createWorker() {
            queueMicrotask(() => {
              now += 600000;
              worker.emit("message", JSON.stringify(nativeAnswer()));
            });
            return worker;
          },
        },
      );
      expect(result.kind).toBe("success");
      expect(terminated).toBe(true);
    } finally {
      clock.mockRestore();
    }
  }
});
test("Codex encoding refusal does not acknowledge dispatch", async () => {
  let dispatched = false;
  let created = false;
  await expect(
    isolatedCodexInference(
      { ...request, sessionId: "" },
      {
        onDispatch: () => {
          dispatched = true;
        },
      },
      {
        createWorker() {
          created = true;
          throw new Error("unexpected worker");
        },
      },
    ),
  ).rejects.toMatchObject({ code: "policy" });
  expect(created).toBe(false);
  expect(dispatched).toBe(false);
});

test("Codex host acknowledges only validated worker dispatch messages", async () => {
  for (const dispatched of [false, true]) {
    let acknowledgements = 0;
    const worker = new EventEmitter() as Worker;
    worker.terminate = async () => 0;
    await expect(
      isolatedCodexInference(
        request,
        {
          onDispatch: () => {
            acknowledgements++;
          },
        },
        {
          createWorker() {
            queueMicrotask(() => {
              if (dispatched) worker.emit("message", JSON.stringify({ kind: "dispatch" }));
              worker.emit(
                "message",
                JSON.stringify({ kind: "failure", code: "network", usage: nativeAnswer().usage }),
              );
            });
            return worker;
          },
        },
      ),
    ).rejects.toMatchObject({ code: "network" });
    expect(acknowledgements).toBe(dispatched ? 1 : 0);
  }
});

const request = {
  model: "gpt-5.4",
  instructions: "test",
  messages: [],
  tools: [],
  sessionId: "test",
  accessToken: "fake",
  toolChoice: "auto" as const,
};
test("worker creation consumes the absolute request deadline and late success is refused", async () => {
  let terminated = false;
  const worker = new EventEmitter() as Worker;
  worker.terminate = async () => {
    terminated = true;
    return 0;
  };
  await expect(
    isolatedCodexInference(
      request,
      { timeoutMs: 10 },
      {
        createWorker() {
          const end = Date.now() + 30;
          while (Date.now() < end) {}
          queueMicrotask(() =>
            worker.emit(
              "message",
              JSON.stringify({
                kind: "success",
                usage: { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0, complete: false },
                message: {
                  role: "assistant",
                  api: "openai-codex-responses",
                  provider: "openai-codex",
                  model: "gpt-5.4",
                  timestamp: 1,
                  stopReason: "stop",
                  content: [],
                  usage: {
                    input: 0,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 0,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                  },
                },
              }),
            ),
          );
          return worker;
        },
      },
    ),
  ).rejects.toMatchObject({ code: "abort" });
  expect(terminated).toBe(true);
});
