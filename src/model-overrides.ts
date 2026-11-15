import type { Config } from "./config.ts";
import type { ModelStage, ModelStats } from "./types.ts";

const STAGES = new Set<ModelStage>([
  "correctness",
  "correctness_tests",
  "guidelines",
  "security",
  "maintainability",
  "verifier",
  "classifier",
  "gate",
  "ask",
]);

const MAX_MODEL_LENGTH = 120;

export function validateModelOverrides(overrides: Partial<ModelStats>): void {
  for (const [stage, model] of Object.entries(overrides)) {
    if (!STAGES.has(stage as ModelStage)) throw new Error(`unknown model stage: ${stage}`);
    if (model !== undefined) validateModelRoute(model);
  }
}
export function parseModelOverrides(value: string): Partial<ModelStats> {
  const out: Partial<ModelStats> = {};
  for (const raw of value.split(",")) {
    const item = raw.trim();
    if (!item) continue;
    const index = item.indexOf("=");
    if (index <= 0) throw new Error(`invalid model override: ${item}`);
    const stage = item.slice(0, index).trim() as ModelStage;
    const model = item.slice(index + 1).trim();
    if (out[stage]) throw new Error(`duplicate model stage: ${stage}`);
    validateModelOverrides({ [stage]: model });
    out[stage] = model;
  }
  return out;
}
export function resolveEffectiveModels(config: Config, overrides: Partial<ModelStats> = {}): ModelStats {
  validateModelOverrides(overrides);
  const models = { ...config.models, ...overrides };
  return { ...models, ask: overrides.ask ?? config.models.ask ?? config.models.verifier };
}

export function modelForReviewer(
  reviewer: ModelStage,
  models: ModelStats,
  profile: { correctness_model?: "correctness" | "correctness_tests" },
  overrides: Partial<ModelStats>,
): string {
  if (reviewer === "correctness" && profile.correctness_model === "correctness_tests")
    return overrides.correctness ?? (models.correctness_tests as string);
  if (reviewer === "maintainability") return models.maintainability ?? (models.guidelines as string);
  return models[reviewer] as string;
}

export function validateModelRoute(model: string): void {
  const parts = model.split("/");
  if (
    model.length === 0 ||
    model.length > MAX_MODEL_LENGTH ||
    hasControlCharacter(model) ||
    parts.length < 2 ||
    parts.some((part) => part.length === 0 || part.startsWith("-"))
  ) {
    throw new Error(`invalid model: ${model}`);
  }
}

function hasControlCharacter(value: string): boolean {
  return [...value].some((char) => {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127;
  });
}
