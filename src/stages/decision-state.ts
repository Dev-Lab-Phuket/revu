import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const MAX_BYTES = 3600;
const EPSILON = 1e-6;

export interface DecisionState {
  state: Record<string, unknown>;
  digest: string;
}

export interface DecisionCalibration {
  model: string;
  question: string;
  options: string[];
  instructions_version: string;
  temperature: number;
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .filter((key) => object[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function buildDecisionState(
  source: Record<string, unknown>,
  instructions: string,
  instructionsVersion: string,
  criteria: Record<string, string> = {},
): DecisionState | null {
  const state = structuredClone(source);
  const size = () => Buffer.byteLength(canonicalJson({ state, instructions, criteria }), "utf8");
  for (const key of ["changed_lines", "hunk_headers", "rule_ids"] as const) {
    if (size() <= MAX_BYTES) break;
    const values = state[key];
    if (!Array.isArray(values) || !values.length) continue;
    let low = 0;
    let high = values.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      state[key] = values.slice(0, middle);
      if (size() <= MAX_BYTES) low = middle;
      else high = middle - 1;
    }
    state[key] = values.slice(0, low);
  }
  if (size() > MAX_BYTES) return null;
  const canonical = canonicalJson(state);
  return {
    state,
    digest: createHash("sha256").update(canonical).update("\0").update(instructionsVersion).digest("hex"),
  };
}

export async function readDecisionCalibration(configDir: string): Promise<DecisionCalibration[]> {
  try {
    const parsed: unknown = JSON.parse(
      await readFile(join(configDir, "decisions", "calibration.json"), "utf8"),
    );
    const rows = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object"
        ? (parsed as { entries?: unknown }).entries
        : null;
    return Array.isArray(rows) ? rows.filter(validCalibration) : [];
  } catch {
    return [];
  }
}

export function calibrationFor(
  rows: DecisionCalibration[],
  model: string,
  question: string,
  options: string[],
  instructionsVersion: string,
): DecisionCalibration | undefined {
  return rows.find(
    (row) =>
      row.model === model &&
      row.question === question &&
      canonicalJson([...row.options].sort()) === canonicalJson([...options].sort()) &&
      row.instructions_version === instructionsVersion,
  );
}

export function calibrateAnswer(
  answer: { p_true: number } | { probs: Record<string, number> },
  calibration: DecisionCalibration | undefined,
): { p_true: number } | { probs: Record<string, number> } | null {
  if (!calibration) return null;
  const temperature = Math.min(20, Math.max(0.05, calibration.temperature));
  if ("p_true" in answer) {
    const p = Math.min(1 - EPSILON, Math.max(EPSILON, answer.p_true));
    const logit = Math.log(p / (1 - p)) / temperature;
    return { p_true: 1 / (1 + Math.exp(-logit)) };
  }
  const entries = Object.entries(answer.probs);
  const weights = entries.map(([, p]) => Math.exp(Math.log(Math.max(EPSILON, p)) / temperature));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  return { probs: Object.fromEntries(entries.map(([key], index) => [key, (weights[index] ?? 0) / total])) };
}

function validCalibration(value: unknown): value is DecisionCalibration {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.model === "string" &&
    typeof row.question === "string" &&
    Array.isArray(row.options) &&
    row.options.every((option) => typeof option === "string") &&
    typeof row.instructions_version === "string" &&
    typeof row.temperature === "number" &&
    Number.isFinite(row.temperature) &&
    row.temperature > 0
  );
}
