import type { DecisionQuestion } from "./decision.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && actual.every((key, index) => key === keys[index]);
}

export function toLayaQuestion(definition: DecisionQuestion): Record<string, unknown> {
  return definition.type === "choice"
    ? { type: definition.type, instructions: definition.instructions, criteria: definition.criteria ?? {} }
    : { type: definition.type, instructions: definition.instructions };
}

export function fromLayaAnswer(
  definition: DecisionQuestion,
  raw: unknown,
): { p_true: number } | { probs: Record<string, number> } | null {
  if (!isRecord(raw) || definition.type === "score") return null;
  if (definition.type === "noul") {
    const p = raw.noul;
    return (raw.type === undefined || raw.type === "noul") &&
      typeof p === "number" &&
      Number.isFinite(p) &&
      p >= 0 &&
      p <= 1
      ? { p_true: p }
      : null;
  }
  const criteria = definition.criteria;
  const probabilities = raw.probabilities;
  if (
    !criteria ||
    (raw.type !== undefined && raw.type !== "choice") ||
    !isRecord(probabilities) ||
    !exactKeys(probabilities, Object.keys(criteria).sort())
  )
    return null;
  const entries = Object.entries(probabilities);
  if (
    entries.some(
      ([, probability]) =>
        typeof probability !== "number" || !Number.isFinite(probability) || probability < 0,
    ) ||
    Math.abs(entries.reduce((sum, [, probability]) => sum + (probability as number), 0) - 1) > 1e-3
  )
    return null;
  const selected = raw.choice;
  if (
    selected !== undefined &&
    (typeof selected !== "string" ||
      typeof probabilities[selected] !== "number" ||
      entries.some(([, probability]) => (probability as number) > (probabilities[selected] as number)))
  )
    return null;
  return { probs: Object.fromEntries(entries) as Record<string, number> };
}

export function normalizeLayaAnswers(
  body: unknown,
  questions: Record<string, DecisionQuestion>,
): Record<string, { p_true: number } | { probs: Record<string, number> }> | null {
  if (!isRecord(body) || !isRecord(body.answers) || !exactKeys(body.answers, Object.keys(questions).sort()))
    return null;
  const result: Record<string, { p_true: number } | { probs: Record<string, number> }> = {};
  for (const [id, definition] of Object.entries(questions)) {
    const answer = fromLayaAnswer(definition, body.answers[id]);
    if (!answer) return null;
    result[id] = answer;
  }
  return result;
}
