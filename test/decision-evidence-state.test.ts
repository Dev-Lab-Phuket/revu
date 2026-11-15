import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDecisionsExportCommand } from "../src/cli/decisions.ts";
import { StateDb } from "../src/state/db.ts";

const input = {
  repo: "owner/repo",
  question: "gate" as const,
  subject_key: "src/a.ts",
  state_digest: "a".repeat(64),
  state_json: "{}",
  model: "model",
  mode: "shadow" as const,
  created_at: "2026-01-01T00:00:00.000Z",
};

const raw = (state: StateDb) => (state as unknown as { db: Database }).db;

test("fresh decisions schema stores nullable ONNX evidence", async () => {
  const state = await StateDb.open(":memory:");
  try {
    const columns = raw(state).query("PRAGMA table_info(decisions)").all() as {
      name: string;
      type: string;
      notnull: number;
    }[];
    expect(
      columns
        .filter((column) => ["input_tokens", "truncated"].includes(column.name))
        .map(({ name, type, notnull }) => ({ name, type, notnull })),
    ).toEqual([
      { name: "input_tokens", type: "INTEGER", notnull: 0 },
      { name: "truncated", type: "INTEGER", notnull: 0 },
    ]);

    const omitted = state.insertDecision(input);
    const trueValue = state.insertDecision({
      ...input,
      subject_key: "src/b.ts",
      input_tokens: 1024,
      truncated: true,
    });
    const falseValue = state.insertDecision({
      ...input,
      subject_key: "src/c.ts",
      input_tokens: 0,
      truncated: false,
    });
    expect(state.getDecision(omitted)).toMatchObject({ input_tokens: null, truncated: null });
    expect(state.getDecision(trueValue)).toMatchObject({ input_tokens: 1024, truncated: true });
    expect(state.getDecision(falseValue)).toMatchObject({ input_tokens: 0, truncated: false });
    state.labelDecision({ id: trueValue, label: "full", label_source: "teacher" });
    expect(state.listDecisionExport()).toContainEqual(
      expect.objectContaining({ id: trueValue, truncated: true }),
    );
  } finally {
    state.close();
  }
});

test("decision evidence migration upgrades old schemas idempotently", async () => {
  const root = await mkdtemp(join(tmpdir(), "revu-decision-evidence-"));
  const path = join(root, "state.db");
  try {
    const seeded = await StateDb.open(path);
    const id = seeded.insertDecision(input);
    seeded.close();

    const legacy = new Database(path);
    legacy.exec(
      "ALTER TABLE decisions DROP COLUMN input_tokens; ALTER TABLE decisions DROP COLUMN truncated; PRAGMA user_version = 31",
    );
    legacy.close();

    const migrated = await StateDb.open(path);
    expect(migrated.getDecision(id)).toMatchObject({ input_tokens: null, truncated: null });
    migrated.close();

    const reopened = await StateDb.open(path);
    expect(
      (raw(reopened).query("PRAGMA table_info(decisions)").all() as { name: string }[]).filter((column) =>
        ["input_tokens", "truncated"].includes(column.name),
      ),
    ).toHaveLength(2);
    reopened.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("decision export remains limited to its existing JSONL contract", async () => {
  const state = await StateDb.open(":memory:");
  try {
    const id = state.insertDecision({ ...input, input_tokens: 1024, truncated: false });
    state.labelDecision({ id, label: "full", label_source: "teacher" });
    const output: string[] = [];
    await runDecisionsExportCommand({ question: "gate", state, stdout: (line) => output.push(line) });
    expect(output).toEqual([JSON.stringify({ state: "{}", label: "full", label_source: "teacher" })]);
  } finally {
    state.close();
  }
});
