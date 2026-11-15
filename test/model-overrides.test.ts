import { expect, test } from "bun:test";
import { modelForReviewer, parseModelOverrides, resolveEffectiveModels } from "../src/model-overrides.ts";

test("parses stage model overrides", () => {
  expect(parseModelOverrides("correctness=openai/gpt-5.5/reasoning, verifier=openai/gpt-5.2")).toEqual({
    correctness: "openai/gpt-5.5/reasoning",
    verifier: "openai/gpt-5.2",
  });
});

test("rejects invalid model overrides", () => {
  expect(() => parseModelOverrides("correctness=gpt")).toThrow(/invalid model/);
  expect(() => parseModelOverrides("correctness=")).toThrow(/invalid model/);
  expect(() => parseModelOverrides("correctness=/gpt")).toThrow(/invalid model/);
  expect(() => parseModelOverrides("correctness=openai//gpt")).toThrow(/invalid model/);
  expect(() => parseModelOverrides("other=openai/gpt-5.5")).toThrow(/unknown model stage/);
  expect(() => parseModelOverrides("verifier=openai/a,verifier=openai/b")).toThrow(/duplicate model stage/);
  expect(() => parseModelOverrides("correctness=-openai/gpt")).toThrow(/invalid model/);
  expect(() => parseModelOverrides("correctness=openai/-gpt")).toThrow(/invalid model/);
  expect(parseModelOverrides("correctness=openai/claude")).toEqual({ correctness: "openai/claude" });
  expect(parseModelOverrides("correctness=anthropic/claude-3-7-sonnet")).toEqual({
    correctness: "anthropic/claude-3-7-sonnet",
  });
  expect(parseModelOverrides("correctness=custom-provider/custom-model")).toEqual({
    correctness: "custom-provider/custom-model",
  });
  expect(() => parseModelOverrides("correctness=openai/gpt\n5")).toThrow(/invalid model/);
});

const config = {
  models: {
    correctness: "openai/c",
    correctness_tests: "openai/t",
    guidelines: "openai/g",
    security: "openai/s",
    verifier: "openai/v",
    classifier: "openai/cl",
  },
} as never;

test("resolves effective models without mutating config", () => {
  const models = resolveEffectiveModels(config, { verifier: "openai/v2", classifier: "openai/cl2" });
  expect(models).toEqual({
    correctness: "openai/c",
    correctness_tests: "openai/t",
    guidelines: "openai/g",
    security: "openai/s",
    verifier: "openai/v2",
    ask: "openai/v",
    classifier: "openai/cl2",
  });
  expect((config as { models: Record<string, string> }).models.verifier).toBe("openai/v");
});

test("routes quick correctness through test lane unless explicitly overridden", () => {
  const models = resolveEffectiveModels(config);
  expect(modelForReviewer("correctness", models, { correctness_model: "correctness_tests" }, {})).toBe(
    "openai/t",
  );
  expect(
    modelForReviewer(
      "correctness",
      models,
      { correctness_model: "correctness_tests" },
      { correctness: "openai/o" },
    ),
  ).toBe("openai/o");
  expect(modelForReviewer("correctness", models, { correctness_model: "correctness" }, {})).toBe("openai/c");
});

test("validates programmatic model overrides", () => {
  expect(() => resolveEffectiveModels(config, { other: "openai/gpt-5.5" } as never)).toThrow(
    /unknown model stage/,
  );
  expect(() => resolveEffectiveModels(config, { verifier: "gpt" })).toThrow(/invalid model/);
});
