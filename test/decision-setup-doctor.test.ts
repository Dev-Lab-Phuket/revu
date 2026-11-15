import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDecisionsSetupCommand } from "../src/cli/decisions.ts";
import { runDoctor } from "../src/cli/doctor.ts";
import { ConfigSchema } from "../src/config.ts";

test("decision setup rejects non-ONNX backends and sources without truthful provenance", async () => {
  await expect(
    runDecisionsSetupCommand({ backend: "laya-http", from: ".", modelDir: "/tmp/model" }),
  ).rejects.toThrow("--backend must be laya-onnx");
  const source = await mkdtemp(join(tmpdir(), "revu-laya-source-"));
  try {
    await expect(
      runDecisionsSetupCommand({ backend: "laya-onnx", from: source, modelDir: "/tmp/model" }),
    ).rejects.toThrow("requires manifest.json");
  } finally {
    await rm(source, { recursive: true, force: true });
  }
});

test("shallow doctor distinguishes off, HTTP, and unconfigured ONNX without loading", async () => {
  const base = {
    gh: async () => ({ ok: true, detail: "ok" }),
    runnerCheck: async () => ({ ok: true, detail: "ok" }),
  };
  for (const [decisions, expected] of [
    [{}, "backend=off"],
    [{ backend: "laya-http", url: "http://127.0.0.1:7791" }, "ONNX not selected"],
    [{ backend: "laya-onnx" }, "unconfigured"],
  ] as const) {
    const result = await runDoctor({
      ...base,
      loadConfig: async () => ConfigSchema.parse({ decisions, hindsight: { enabled: false } }),
    });
    expect(result.checks.find((check) => check.name === "decisions-onnx")?.detail).toContain(expected);
  }
});

test("doctor gives the client ownership of ONNX loading", async () => {
  const source = await Bun.file(new URL("../src/cli/doctor.ts", import.meta.url)).text();
  expect(source).toContain("load: loadLayaSdk");
  expect(source).not.toContain("const session = await loadLayaSdk");
});

test("CLI wires local setup and doctor deep options", async () => {
  const source = await Bun.file(new URL("../src/cli/index.ts", import.meta.url)).text();
  expect(source).toContain('.command("setup")');
  expect(source).toContain('.requiredOption("--backend <backend>"');
  expect(source).toContain('.requiredOption("--from <local-path>"');
  expect(source).toMatch(
    /\.option\(\s*"--deep",\s*"load selected ONNX bundle and run a smoke test; explicitly opted-in owner subscription probe"/,
  );
});
