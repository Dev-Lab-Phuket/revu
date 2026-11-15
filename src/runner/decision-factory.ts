import { resolve } from "node:path";
import type { Config } from "../config.ts";
import { type DecisionClient, LayaHttpDecisionClient } from "./decision.ts";
import { LayaOnnxDecisionClient, type LayaOnnxDecisionOptions } from "./decision-onnx.ts";

const onnxClients = new Map<string, LayaOnnxDecisionClient>();

export type DecisionFactoryOptions = {
  warn?: (message: string) => void;
  onnx?: Omit<LayaOnnxDecisionOptions, "modelDir" | "timeoutMs" | "loadTimeoutMs" | "threads" | "warn">;
};

export async function closeDecisionClients(): Promise<void> {
  const clients = [...new Set(onnxClients.values())];
  onnxClients.clear();

  let failure: unknown;
  await Promise.all(
    clients.map(async (client) => {
      try {
        await client.close();
      } catch (error) {
        failure ??= error;
      }
    }),
  );
  if (failure) throw failure;
}

export function createDecisionClient(
  config: Config["decisions"],
  options: DecisionFactoryOptions = {},
): DecisionClient | null {
  const warn = options.warn ? { warn: options.warn } : {};
  if (config.backend === "off") return null;
  if (config.backend === "laya-http") {
    return new LayaHttpDecisionClient({ url: config.url, timeoutMs: config.timeout_ms, ...warn });
  }

  const onnx = config.onnx ?? {
    model_dir: "~/.cache/revu/laya-onnx/typed-decisions",
    load_timeout_ms: 60_000,
    threads: 4,
    worker: "auto" as const,
  };
  const clientOptions = {
    modelDir: onnx.model_dir,
    timeoutMs: config.timeout_ms,
    loadTimeoutMs: onnx.load_timeout_ms,
    threads: onnx.threads,
    ...warn,
  };
  if (options.onnx) return new LayaOnnxDecisionClient({ ...clientOptions, ...options.onnx });

  const key = JSON.stringify({
    modelDir: normalizeModelDir(onnx.model_dir),
    threads: onnx.threads,
    timeoutMs: config.timeout_ms,
    loadTimeoutMs: onnx.load_timeout_ms,
  });
  const existing = onnxClients.get(key);
  if (existing) return existing;

  const client = new LayaOnnxDecisionClient(clientOptions);
  const close = client.close.bind(client);
  client.close = async () => {
    try {
      await close();
    } finally {
      if (onnxClients.get(key) === client) onnxClients.delete(key);
    }
  };
  onnxClients.set(key, client);
  return client;
}

function normalizeModelDir(modelDir: string): string {
  const expanded = modelDir.startsWith("~/") ? `${process.env.HOME ?? "~"}/${modelDir.slice(2)}` : modelDir;
  return resolve(expanded);
}
