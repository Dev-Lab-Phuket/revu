import { expect, test } from "bun:test";
import { runDecisionsSetupCommand } from "../src/cli/decisions.ts";
import { onnxSdkStatus } from "../src/cli/doctor.ts";
import { loadLayaSdk } from "../src/runner/decision-onnx.ts";
import {
  COMPILED_ONNX_UNSUPPORTED,
  isCompiledBinary,
  resolveOptionalModule,
} from "../src/runner/optional-module.ts";

test("compiled binary detection covers Bun virtual and Windows paths", () => {
  expect(isCompiledBinary("/$bunfs/root/index.js")).toBe(true);
  expect(isCompiledBinary("C:\\app~BUNindex.js")).toBe(true);
  expect(isCompiledBinary("/repo/src/cli/index.ts")).toBe(false);
});

test("compiled optional modules are unavailable without resolution", () => {
  expect(resolveOptionalModule("@receptron/laya", true)).toEqual({
    available: false,
    error: COMPILED_ONNX_UNSUPPORTED,
  });
});

test("source resolution retains install hint for a missing package", () => {
  const result = resolveOptionalModule("revu-optional-package-does-not-exist", false);
  expect(result).toMatchObject({ available: false });
  expect(result.available ? "" : result.error).toContain(
    "bun add --optional revu-optional-package-does-not-exist",
  );
});

test("source resolution finds the installed optional SDK", () => {
  expect(resolveOptionalModule("@receptron/laya", false)).toMatchObject({ available: true });
});

test("compiled Laya load rejects before importing packages", async () => {
  await expect(loadLayaSdk("/missing", 1, true)).rejects.toThrow(COMPILED_ONNX_UNSUPPORTED);
});

test("compiled doctor status is resolve-only and actionable", () => {
  expect(onnxSdkStatus((specifier) => resolveOptionalModule(specifier, true))).toEqual({
    available: false,
    detail: COMPILED_ONNX_UNSUPPORTED,
  });
});

test("compiled setup rejects before reading source or creating a destination", async () => {
  await expect(
    runDecisionsSetupCommand({
      backend: "laya-onnx",
      from: "/missing",
      modelDir: "/missing",
      compiled: true,
    }),
  ).rejects.toThrow(COMPILED_ONNX_UNSUPPORTED);
});
