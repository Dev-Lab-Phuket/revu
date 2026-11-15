import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { LayaOnnxDecisionClient } from "../src/runner/decision-onnx.ts";

type RawAnswer = { type: string; noul?: number; probabilities?: Record<string, number> };
type CanonicalAnswer = { p_true: number } | { probs: Record<string, number> };
type Fixture = {
  request: {
    state: Record<string, unknown>;
    questions: Record<
      string,
      { type: "noul" | "choice" | "score"; instructions: string; criteria?: Record<string, string> }
    >;
  };
  answers: Record<string, RawAnswer>;
};

const modelDir = process.env.LAYA_MODEL_DIR;

test.skipIf(!modelDir)("replays typed Laya ONNX fixtures deterministically", async () => {
  const fixtures = await Promise.all(
    ["gate-choice.json", "noul.json", "reply-choice.json"].map(
      async (file) =>
        JSON.parse(await readFile(join(import.meta.dir, "fixtures/laya", file), "utf8")) as Fixture,
    ),
  );
  const client = new LayaOnnxDecisionClient({ modelDir: modelDir ?? "" });
  try {
    for (const fixture of fixtures) {
      const first = await client.decide(fixture.request.state, fixture.request.questions);
      expect(first).not.toBeNull();
      expectCanonicalAnswers(first?.answers ?? {}, canonicalExpected(fixture), 1e-3);
      const warm = await client.decide(fixture.request.state, fixture.request.questions);
      expect(warm).not.toBeNull();
      expectCanonicalAnswers(warm?.answers ?? {}, first?.answers ?? {}, 1e-6);
    }
    const questions = Object.assign({}, ...fixtures.map((fixture) => fixture.request.questions));
    const state = {
      changed_lines: ["return saveCheckout(order);"],
      file: "src/payments/checkout.ts",
      finding: "Order save errors are not surfaced to the caller.",
      kind: "bug",
      reply: "Good catch — fixed in the latest commit.",
      severity: "medium",
      thread: "Checkout error handling review thread",
    };
    expect(Object.keys(questions).sort()).toEqual(["gate", "reply", "second_sample"]);
    // Shared-state inference is a distinct request: validate its contract, never fixture parity.
    const batch = await client.decide(state, questions);
    expectCanonicalBatchAnswers(batch?.answers ?? {}, questions);
    const warmBatch = await client.decide(state, questions);
    expect(warmBatch).not.toBeNull();
    expectCanonicalAnswers(warmBatch?.answers ?? {}, batch?.answers ?? {}, 1e-6);
  } finally {
    await client.close();
  }
});

function canonicalExpected(fixture: Fixture): Record<string, CanonicalAnswer> {
  return Object.fromEntries(
    Object.entries(fixture.answers).map(([id, answer]) => {
      if (answer.type === "noul") return [id, { p_true: answer.noul ?? Number.NaN }];
      return [id, { probs: answer.probabilities ?? {} }];
    }),
  );
}

function expectCanonicalBatchAnswers(
  actual: Record<string, unknown>,
  questions: Fixture["request"]["questions"],
): void {
  expect(Object.keys(actual).sort()).toEqual(["gate", "reply", "second_sample"]);
  for (const [id, question] of Object.entries(questions)) {
    const answer = actual[id] as { p_true?: unknown; probs?: Record<string, unknown> };
    if (question.type === "noul") {
      expect(Object.keys(answer ?? {}).sort()).toEqual(["p_true"]);
      expectProbability(answer?.p_true);
      continue;
    }
    const criteria = Object.keys(question.criteria ?? {}).sort();
    expect(Object.keys(answer ?? {}).sort()).toEqual(["probs"]);
    expect(Object.keys(answer?.probs ?? {}).sort()).toEqual(criteria);
    const probabilities = Object.values(answer?.probs ?? {}) as number[];
    for (const probability of probabilities) expectProbability(probability);
    expect(
      Math.abs(probabilities.reduce((sum, probability) => sum + (probability as number), 0) - 1),
    ).toBeLessThanOrEqual(1e-3);
  }
}

function expectProbability(value: unknown): void {
  expect(typeof value).toBe("number");
  expect(Number.isFinite(value)).toBe(true);
  expect(value as number).toBeGreaterThanOrEqual(0);
  expect(value as number).toBeLessThanOrEqual(1);
}

function expectCanonicalAnswers(
  actual: Record<string, unknown>,
  expected: Record<string, unknown>,
  maxDelta: number,
): void {
  expect(Object.keys(actual).sort()).toEqual(Object.keys(expected).sort());
  for (const [id, raw] of Object.entries(expected)) {
    const answer = raw as CanonicalAnswer;
    const value = actual[id] as { p_true?: unknown; probs?: Record<string, unknown> };
    if ("p_true" in answer) expectMaxDelta(value?.p_true, answer.p_true, maxDelta);
    else {
      expect(Object.keys(value?.probs ?? {}).sort()).toEqual(Object.keys(answer.probs).sort());
      for (const [label, probability] of Object.entries(answer.probs))
        expectMaxDelta(value?.probs?.[label], probability, maxDelta);
    }
  }
}

function expectMaxDelta(actual: unknown, expected: number, maxDelta: number): void {
  expect(typeof actual).toBe("number");
  expect(Number.isFinite(actual)).toBe(true);
  expect(Math.abs((actual as number) - expected)).toBeLessThanOrEqual(maxDelta);
}
