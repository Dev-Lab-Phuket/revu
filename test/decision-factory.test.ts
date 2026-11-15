import { afterEach, expect, mock, test } from "bun:test";
import type { Config } from "../src/config.ts";

let close = async (): Promise<void> => {};
let closeCalls = 0;
let clientLoads = 0;

class FakeOnnxDecisionClient {
  constructor() {
    clientLoads++;
  }
  #onClose = close;

  close = () => {
    closeCalls += 1;
    return this.#onClose();
  };
}

mock.module("../src/runner/decision-onnx.ts", () => ({
  LayaOnnxDecisionClient: FakeOnnxDecisionClient,
  loadLayaSdk: async () => {
    throw new Error("unexpected SDK load");
  },
}));

const { closeDecisionClients, createDecisionClient } = await import("../src/runner/decision-factory.ts");
const { withDecisionClientLifetime } = await import("../src/cli/index.ts");

afterEach(async () => {
  close = async () => {};
  await closeDecisionClients();
});

function onnx(modelDir = "/tmp/laya"): Config["decisions"] {
  return {
    backend: "laya-onnx",
    url: "http://127.0.0.1:7791",
    timeout_ms: 1500,
    onnx: { model_dir: modelDir, load_timeout_ms: 60_000, threads: 4, worker: "auto" },
  } as Config["decisions"];
}

test("factory caches normalized production ONNX clients and evicts on close", async () => {
  const first = createDecisionClient(onnx("/tmp/laya/.."));
  const same = createDecisionClient(onnx("/tmp"));
  expect(first).toBe(same);
  await first?.close?.();
  expect(createDecisionClient(onnx("/tmp"))).not.toBe(first);
});

test("factory evicts a client when its underlying close rejects", async () => {
  const failure = new Error("close failed");
  close = async () => {
    throw failure;
  };
  const first = createDecisionClient(onnx("/tmp/close-reject"));

  await expect(first?.close?.()).rejects.toBe(failure);

  close = async () => {};
  expect(createDecisionClient(onnx("/tmp/close-reject"))).not.toBe(first);
});

test("a stale second close cannot evict a newer cached client", async () => {
  const first = createDecisionClient(onnx("/tmp/stale-close"));
  await first?.close?.();
  const fresh = createDecisionClient(onnx("/tmp/stale-close"));

  await first?.close?.();

  expect(createDecisionClient(onnx("/tmp/stale-close"))).toBe(fresh);
});

test("factory cleanup closes each cached client once and permits recreation", async () => {
  closeCalls = 0;
  const first = createDecisionClient(onnx("/tmp/cleanup-first"));
  const second = createDecisionClient(onnx("/tmp/cleanup-second"));

  await closeDecisionClients();

  expect(closeCalls).toBe(2);
  expect(createDecisionClient(onnx("/tmp/cleanup-first"))).not.toBe(first);
  expect(createDecisionClient(onnx("/tmp/cleanup-second"))).not.toBe(second);
});

test("factory cleanup closes remaining clients and clears cache after a rejection", async () => {
  closeCalls = 0;
  close = async () => {};
  const first = createDecisionClient(onnx("/tmp/cleanup-good"));
  const failure = new Error("close failed");
  close = async () => {
    throw failure;
  };
  const second = createDecisionClient(onnx("/tmp/cleanup-reject"));
  close = async () => {};

  await expect(closeDecisionClients()).rejects.toBe(failure);

  expect(closeCalls).toBe(2);
  expect(createDecisionClient(onnx("/tmp/cleanup-good"))).not.toBe(first);
  expect(createDecisionClient(onnx("/tmp/cleanup-reject"))).not.toBe(second);
});

test("factory bypasses cache for injected ONNX options and never caches HTTP", () => {
  expect(createDecisionClient(onnx("/tmp/injected"), { onnx: { now: () => 0 } })).not.toBe(
    createDecisionClient(onnx("/tmp/injected"), { onnx: { now: () => 0 } }),
  );
  const http = { ...onnx(), backend: "laya-http" as const };
  expect(createDecisionClient(http)).not.toBe(createDecisionClient(http));
});

test("poll/TUI-style operations retain one shared client until process cleanup", async () => {
  closeCalls = 0;
  clientLoads = 0;
  const useFactory = () => createDecisionClient(onnx("/tmp/process-lifetime"));
  const first = useFactory();
  const second = useFactory();

  expect(second).toBe(first);
  await Promise.all([Promise.resolve(first), Promise.resolve(second)]);
  expect(closeCalls).toBe(0);
  expect(clientLoads).toBe(1);

  await closeDecisionClients();
  expect(closeCalls).toBe(1);
  expect(useFactory()).not.toBe(first);
});

test("top-level cleanup warns without replacing command results", async () => {
  const cleanupFailure = new Error("close failed");
  const originalFailure = new Error("command failed");
  const warnings: unknown[][] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => warnings.push(args);
  try {
    close = async () => {
      throw cleanupFailure;
    };
    createDecisionClient(onnx("/tmp/top-level-success"));
    await expect(withDecisionClientLifetime(async () => "ok")).resolves.toBe("ok");

    createDecisionClient(onnx("/tmp/top-level-failure"));
    await expect(
      withDecisionClientLifetime(async () => {
        throw originalFailure;
      }),
    ).rejects.toBe(originalFailure);
    expect(warnings).toEqual([
      ["warning: decision backend cleanup failed"],
      ["warning: decision backend cleanup failed"],
    ]);
  } finally {
    console.error = originalError;
  }
});
