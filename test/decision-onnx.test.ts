import { expect, test } from "bun:test";
import { LayaOnnxDecisionClient } from "../src/runner/decision-onnx.ts";

const question = { gate: { type: "noul" as const, instructions: "gate" } };
const bundle = { dir: "/bundle", model_id: "laya-onnx:typed-decisions@ca216e05fb96", max_len: 2048 };
const answer = { answers: { gate: { type: "noul", noul: 0.8 } }, usage: { input_tokens: 2040 } };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function tick(): Promise<void> {
  await Bun.sleep(1);
}

test("loads once, serializes systemOne, and records truncation", async () => {
  let loadCalls = 0;
  let calls = 0;
  let active = 0;
  let max = 0;
  const client = new LayaOnnxDecisionClient({
    modelDir: "/bundle",
    verifyBundle: async () => bundle,
    load: async () => {
      loadCalls++;
      return {
        systemOne: async () => {
          calls++;
          active++;
          max = Math.max(max, active);
          await Promise.resolve();
          active--;
          return answer;
        },
      };
    },
  });
  const [a, b] = await Promise.all([client.decide({}, question), client.decide({}, question)]);
  expect(loadCalls).toBe(1);
  expect(calls).toBe(2);
  expect(max).toBe(1);
  expect(a).toMatchObject({ truncated: true, input_tokens: 2040 });
  expect(b).not.toBeNull();
});

test("queued total timeout never invokes model while another inference owns slot", async () => {
  const firstWork = deferred<typeof answer>();
  let calls = 0;
  const client = new LayaOnnxDecisionClient({
    modelDir: "/bundle",
    timeoutMs: 15,
    verifyBundle: async () => bundle,
    load: async () => ({
      systemOne: async () => {
        calls++;
        return firstWork.promise;
      },
    }),
  });
  const first = client.decide({}, question);
  await tick();
  expect(calls).toBe(1);
  expect(await client.decide({}, question)).toBeNull();
  expect(calls).toBe(1);
  firstWork.resolve(answer);
  expect(await first).toBeNull();
});

test("active abort keeps slot until inference settles", async () => {
  const firstWork = deferred<typeof answer>();
  let calls = 0;
  const client = new LayaOnnxDecisionClient({
    modelDir: "/bundle",
    timeoutMs: 100,
    verifyBundle: async () => bundle,
    load: async () => ({
      systemOne: async () => {
        calls++;
        return calls === 1 ? firstWork.promise : answer;
      },
    }),
  });
  const abort = new AbortController();
  const first = client.decide({}, question, abort.signal);
  await tick();
  const second = client.decide({}, question);
  abort.abort();
  expect(await first).toBeNull();
  expect(calls).toBe(1);
  firstWork.resolve(answer);
  expect(await second).not.toBeNull();
  expect(calls).toBe(2);
});

test("close drains queue, ignores active result, and defers session close", async () => {
  const work = deferred<typeof answer>();
  let closes = 0;
  let calls = 0;
  const client = new LayaOnnxDecisionClient({
    modelDir: "/bundle",
    verifyBundle: async () => bundle,
    load: async () => ({
      systemOne: async () => {
        calls++;
        return work.promise;
      },
      close: () => {
        closes++;
        throw new Error("native close failed");
      },
    }),
  });
  const active = client.decide({}, question);
  await tick();
  const queued = client.decide({}, question);
  await client.close();
  await client.close();
  expect(await queued).toBeNull();
  expect(calls).toBe(1);
  expect(closes).toBe(0);
  work.resolve(answer);
  expect(await active).toBeNull();
  expect(closes).toBe(1);
});

test("late session after load timeout is closed once and never installed", async () => {
  const loading = deferred<{ systemOne: () => Promise<typeof answer>; close: () => Promise<void> }>();
  let closes = 0;
  const client = new LayaOnnxDecisionClient({
    modelDir: "/bundle",
    loadTimeoutMs: 10,
    verifyBundle: async () => bundle,
    load: () => loading.promise,
  });
  expect(await client.decide({}, question)).toBeNull();
  loading.resolve({
    systemOne: async () => answer,
    close: () => {
      closes++;
      throw new Error("native close failed");
    },
  });
  await tick();
  expect(closes).toBe(1);
  expect(await client.decide({}, question)).toBeNull();
});

test("bundle, load, and malformed-answer failures break permanently with one actionable warning", async () => {
  let warnings = 0;
  const unavailable = new LayaOnnxDecisionClient({
    modelDir: "/missing",
    verifyBundle: async () => null,
    warn: (message) => {
      warnings++;
      expect(message).toMatch(/onnx.*(setup|import)/i);
    },
  });
  expect(await unavailable.decide({}, question)).toBeNull();
  expect(await unavailable.decide({}, question)).toBeNull();
  expect(warnings).toBe(1);

  let loadWarnings = 0;
  const failedLoad = new LayaOnnxDecisionClient({
    modelDir: "/bundle",
    verifyBundle: async () => bundle,
    load: async () => {
      throw new Error("SDK import failed");
    },
    warn: () => loadWarnings++,
  });
  expect(await failedLoad.decide({}, question)).toBeNull();
  expect(await failedLoad.decide({}, question)).toBeNull();
  expect(loadWarnings).toBe(1);

  let malformedWarnings = 0;
  const malformed = new LayaOnnxDecisionClient({
    modelDir: "/bundle",
    verifyBundle: async () => bundle,
    load: async () => ({ systemOne: async () => ({ answers: {} }) }),
    warn: () => malformedWarnings++,
  });
  expect(await malformed.decide({}, question)).toBeNull();
  expect(await malformed.decide({}, question)).toBeNull();
  expect(malformedWarnings).toBe(1);
});

test("load is shared, abortable per caller, and excluded from the call deadline", async () => {
  const loading = deferred<{ systemOne: () => Promise<typeof answer> }>();
  const abort = new AbortController();
  let clock = 0;
  let loaderCalls = 0;
  const client = new LayaOnnxDecisionClient({
    modelDir: "/bundle",
    timeoutMs: 1500,
    now: () => clock,
    verifyBundle: async () => bundle,
    load: () => {
      loaderCalls++;
      return loading.promise;
    },
  });

  const cancelled = client.decide({}, question, abort.signal);
  await tick();
  clock = 10_000;
  abort.abort();
  expect(await cancelled).toBeNull();
  loading.resolve({ systemOne: async () => answer });
  await tick();
  expect(await client.decide({}, question)).not.toBeNull();
  expect(loaderCalls).toBe(1);
});

test("inference timeout warns once per minute and retains its slot", async () => {
  const firstWork = deferred<typeof answer>();
  const secondWork = deferred<typeof answer>();
  const warnings: string[] = [];
  let calls = 0;
  const client = new LayaOnnxDecisionClient({
    modelDir: "/bundle",
    timeoutMs: 5,
    verifyBundle: async () => bundle,
    load: async () => ({ systemOne: () => (calls++ === 0 ? firstWork.promise : secondWork.promise) }),
    warn: (message) => warnings.push(message),
  });

  expect(await client.decide({}, question)).toBeNull();
  firstWork.resolve(answer);
  await tick();
  expect(await client.decide({}, question)).toBeNull();
  expect(warnings).toEqual(["decision ONNX inference timed out"]);
  secondWork.resolve(answer);
  await tick();
});

test("aborted queued caller does not stall the next caller", async () => {
  const work = deferred<typeof answer>();
  let calls = 0;
  const client = new LayaOnnxDecisionClient({
    modelDir: "/bundle",
    verifyBundle: async () => bundle,
    load: async () => ({
      systemOne: async () => {
        calls++;
        return calls === 1 ? work.promise : answer;
      },
    }),
  });
  const first = client.decide({}, question);
  await tick();
  const abort = new AbortController();
  const second = client.decide({}, question, abort.signal);
  const third = client.decide({}, question);
  abort.abort();
  expect(await second).toBeNull();
  work.resolve(answer);
  expect(await first).not.toBeNull();
  expect(await third).not.toBeNull();
  expect(calls).toBe(2);
});
