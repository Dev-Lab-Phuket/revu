import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  decisionQuestionIds,
  parseDecisionQuestion,
  parseDecisionSince,
  runDecisionsExportCommand,
} from "../src/cli/decisions.ts";
import { StateDb } from "../src/state/db.ts";

const digest = "a".repeat(64);
const row = (db: StateDb, input: Partial<Parameters<StateDb["insertDecision"]>[0]> = {}) =>
  db.insertDecision({
    repo: "owner/repo",
    question: "gate",
    subject_key: "src/a.ts",
    state_digest: digest,
    state_json: "{}",
    model: "m",
    mode: "shadow",
    created_at: "2026-01-01T00:00:00.000Z",
    ...input,
  });

test("resolved decision export bounds candidates, validates labels, deduplicates, and orders", async () => {
  const db = await StateDb.open(":memory:");
  try {
    const older = row(db);
    const newer = row(db, { created_at: "2026-01-02T00:00:00.000Z" });
    const used = row(db, { subject_key: "src/used.ts" });
    const malformed = row(db, { subject_key: "src/bad.ts" });
    const badLabel = row(db, { subject_key: "src/no.ts" });
    db.labelDecision({ id: older, label: "light", label_source: "teacher" });
    db.labelDecision({ id: newer, label: "skip", label_source: "teacher" });
    db.markDecisionUsed(used);
    db.labelDecision({ id: used, label: "full", label_source: "teacher" });
    db.labelDecision({ id: malformed, label: "full", label_source: "teacher" });
    db.labelDecision({ id: badLabel, label: "no", label_source: "teacher" });
    (db as unknown as { db: Database }).db.run("UPDATE decisions SET state_json = '{' WHERE id = ?", [
      malformed,
    ]);
    expect(db.listResolvedDecisionExport({ since: "2026-01-01T00:00:00.000Z" })).toEqual([
      {
        state: "{}",
        label: "skip",
        label_source: "teacher",
        created_at: "2026-01-02T00:00:00.000Z",
        id: newer,
      },
    ]);
  } finally {
    db.close();
  }
});

test("resolved decision export distinguishes repo and question while retaining within-identity deduplication", async () => {
  const db = await StateDb.open(":memory:");
  try {
    const older = row(db);
    const newer = row(db, { created_at: "2026-01-02T00:00:00.000Z" });
    const otherRepo = row(db, { repo: "other/repo", created_at: "2026-01-03T00:00:00.000Z" });
    const otherQuestion = row(db, {
      question: "second_sample",
      created_at: "2026-01-04T00:00:00.000Z",
    });
    db.labelDecision({ id: older, label: "full", label_source: "teacher" });
    db.labelDecision({ id: newer, label: "skip", label_source: "teacher" });
    db.labelDecision({ id: otherRepo, label: "full", label_source: "teacher" });
    db.labelDecision({ id: otherQuestion, label: "true", label_source: "teacher" });

    expect(db.listResolvedDecisionExport().map(({ id }) => id)).toEqual([newer, otherRepo, otherQuestion]);
  } finally {
    db.close();
  }
});

test("resolved decision export excludes decision labels and accepts each label vocabulary", async () => {
  const db = await StateDb.open(":memory:");
  try {
    const decision = row(db);
    db.labelDecision({ id: decision, label: "full", label_source: "decision" });
    const sample = row(db, { question: "second_sample", subject_key: "chunk" });
    db.labelDecision({ id: sample, label: "true", label_source: "teacher" });
    const verify = row(db, { question: "verify_prefilter", subject_key: "finding" });
    db.labelDecision({ id: verify, label: "real", label_source: "teacher" });
    const reply = row(db, {
      question: "reply",
      subject_key: "owner/repo#1#thread#bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    });
    db.labelDecision({ id: reply, label: "accepted", label_source: "teacher" });
    expect(
      db
        .listResolvedDecisionExport()
        .map(({ label }) => label)
        .sort(),
    ).toEqual(["accepted", "real", "true"]);
  } finally {
    db.close();
  }
});

test("decision accounting keeps fixed questions, since scope, null latency, and median", async () => {
  const db = await StateDb.open(":memory:");
  try {
    const first = row(db, { latency_ms: 1 });
    row(db, { latency_ms: 9, created_at: "2026-01-02T00:00:00.000Z" });
    db.markDecisionUsed(first);
    expect(db.decisionAccounting({ repo: "owner/repo", since: "2026-01-01T00:00:00.000Z" })[0]).toEqual({
      question: "gate",
      calls: 2,
      used: 1,
      used_fraction: 0.5,
      median_latency_ms: 5,
    });
  } finally {
    db.close();
  }
});
test("decisions export emits stable JSONL for every question and no output when empty", async () => {
  const db = await StateDb.open(":memory:");
  try {
    const outputs: string[] = [];
    await expect(
      runDecisionsExportCommand({ question: "gate", state: db, stdout: (line) => outputs.push(line) }),
    ).resolves.toEqual({ exitCode: 0, rows: 0 });
    expect(outputs).toEqual([]);
    const labels = { gate: "full", second_sample: "true", verify_prefilter: "real", reply: "accepted" };
    for (const [index, question] of decisionQuestionIds.entries()) {
      const id = row(db, {
        question,
        subject_key: `subject-${question}`,
        state_digest: String(index).repeat(64),
        state_json: JSON.stringify({ question }),
        created_at: `2026-01-0${index + 1}T00:00:00.000Z`,
      });
      db.labelDecision({ id, label: labels[question], label_source: "teacher" });
    }
    await runDecisionsExportCommand({ question: "gate", state: db, stdout: (line) => outputs.push(line) });
    expect(outputs).toEqual([
      JSON.stringify({ state: JSON.stringify({ question: "gate" }), label: "full", label_source: "teacher" }),
    ]);
    for (const question of ["second_sample", "verify_prefilter", "reply"] as const) {
      const lines: string[] = [];
      await runDecisionsExportCommand({ question, state: db, stdout: (line) => lines.push(line) });
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ label_source: "teacher" });
    }
  } finally {
    db.close();
  }
});

test("decision CLI parsers accept canonical UTC inputs and reject local or invalid values", () => {
  expect(parseDecisionSince("2026-02-28")).toBe("2026-02-28T00:00:00.000Z");
  expect(parseDecisionSince("2026-02-28T01:02:03+01:00")).toBe("2026-02-28T00:02:03.000Z");
  expect(parseDecisionSince("2026-02-28T01:02:03Z")).toBe("2026-02-28T01:02:03.000Z");
  for (const value of ["2026-02-30", "2026-02-28T01:02:03", "2026-02-28 nope", "2026-13-01T00:00:00Z"])
    expect(() => parseDecisionSince(value)).toThrow();
  expect(parseDecisionQuestion("reply")).toBe("reply");
  expect(() => parseDecisionQuestion("other")).toThrow("--question");
});
