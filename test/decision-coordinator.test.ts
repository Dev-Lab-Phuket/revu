import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../src/config.ts";
import { LayaHttpDecisionClient } from "../src/runner/decision.ts";
import { DECISION_QUESTIONS, DecisionCoordinator } from "../src/stages/decision-coordinator.ts";
import { type DecisionInput, StateDb } from "../src/state/db.ts";

const now = () => new Date("2026-09-24T00:00:00.000Z");
const digest = "a".repeat(64);

async function withDb(run: (db: StateDb, raw: Database) => Promise<void> | void): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "revu-decisions-"));
  const path = join(dir, "state.db");
  try {
    const db = await StateDb.open(path);
    await run(db, (db as unknown as { db: Database }).db);
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function config(mode: "off" | "shadow" | "active", backend: "off" | "laya-http" = "laya-http") {
  return ConfigSchema.parse({ decisions: { backend, url: "http://127.0.0.1:7791", gate: { mode } } })
    .decisions;
}

test("decisions schema migrates idempotently, constrains rows, and has no run foreign key", async () => {
  await withDb(async (db, raw) => {
    expect(raw.query("PRAGMA foreign_key_list(decisions)").all()).toEqual([]);
    expect(raw.query("PRAGMA index_list(decisions)").all()).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "decisions_question_created_at_idx" })]),
    );
    expect(() =>
      raw.run(
        "INSERT INTO decisions(id, repo, question, subject_key, state_digest, state_json, model, mode, created_at) VALUES ('bad', 'owner/repo', 'bad', 'x', ?, '{}', 'm', 'shadow', ?)",
        [digest, now().toISOString()],
      ),
    ).toThrow();
    expect(() =>
      raw.run(
        "INSERT INTO decisions(id, repo, question, subject_key, state_digest, state_json, model, mode, created_at) VALUES ('big', 'owner/repo', 'gate', 'x', ?, ?, 'm', 'shadow', ?)",
        [digest, JSON.stringify({ value: "x".repeat(8192) }), now().toISOString()],
      ),
    ).toThrow();
    db.startRun({ id: "decision-run", repo: "owner/repo", mode: "branch" });
    const id = db.insertDecision({
      repo: "owner/repo",
      run_id: "decision-run",
      question: "gate",
      subject_key: "src/a.ts",
      state_digest: digest,
      state_json: "{}",
      model: "m",
      mode: "shadow",
      created_at: now().toISOString(),
    });
    raw.run("DELETE FROM runs WHERE id = 'decision-run'");
    expect(db.getDecision(id)?.run_id).toBe("decision-run");
  });
});

test("decision latency persistence normalizes values at the direct insert boundary", async () => {
  await withDb((db) => {
    const input: Omit<DecisionInput, "latency_ms"> = {
      repo: "owner/repo",
      question: "gate",
      subject_key: "src/a.ts",
      state_digest: digest,
      state_json: "{}",
      model: "m",
      mode: "shadow",
      created_at: now().toISOString(),
    };
    const values: Array<[number, number | null]> = [
      [1.6, 2],
      [-1, 0],
      [Number.NaN, null],
      [Number.POSITIVE_INFINITY, null],
      [Number.NEGATIVE_INFINITY, null],
    ];
    for (const [latency_ms, expected] of values) {
      const id = db.insertDecision({ ...input, subject_key: `src/${latency_ms}.ts`, latency_ms });
      expect(db.getDecision(id)).toMatchObject({ id, latency_ms: expected });
    }
  });
});

test("decision rows preserve null answers, used and labels, aggregate, and export labeled rows", async () => {
  await withDb((db) => {
    const id = db.insertDecision({
      repo: "owner/repo",
      question: "gate",
      subject_key: "src/a.ts",
      state_digest: digest,
      state_json: "{}",
      probs_json: null,
      model: "m",
      mode: "shadow",
      latency_ms: null,
      created_at: now().toISOString(),
    });
    const second = db.insertDecision({
      repo: "owner/repo",
      question: "gate",
      subject_key: "src/b.ts",
      state_digest: "b".repeat(64),
      state_json: "{}",
      probs_json: '{"probs":{"full":1}}',
      model: "m",
      mode: "active",
      latency_ms: 10,
      created_at: "2026-09-25T00:00:00.000Z",
    });
    expect(db.getDecision(id)).toMatchObject({ probs_json: null, used: false, label: null });
    expect(db.markDecisionUsed(id)).toBe(true);
    expect(db.labelDecision({ id, label: "full", label_source: "human" })).toBe(true);
    expect(db.listDecisionExport({ question: "gate" })).toEqual([
      expect.objectContaining({ id, label: "full", label_source: "human", used: true }),
    ]);
    expect(db.decisionAccounting("owner/repo")).toEqual([
      { question: "gate", calls: 2, used: 1, used_fraction: 0.5, median_latency_ms: 10 },
      { question: "second_sample", calls: 0, used: 0, used_fraction: null, median_latency_ms: null },
      { question: "verify_prefilter", calls: 0, used: 0, used_fraction: null, median_latency_ms: null },
      { question: "reply", calls: 0, used: 0, used_fraction: null, median_latency_ms: null },
    ]);
    expect(db.labelDecision({ id: second, label: "skip", label_source: "teacher" })).toBe(true);
  });
});

test("decision coordinator persists raw and calibrated answers while only active calls return answers", async () => {
  let unavailable = false;
  const client = {
    model: "m",
    decide: async () =>
      unavailable
        ? null
        : { answers: { gate: { probs: { full: 0.2, light: 0.2, skip: 0.6 } } }, latency_ms: 7 },
  };
  const rows: DecisionInput[] = [];
  const recorder = {
    insertDecision: (row: DecisionInput) => {
      rows.push(row);
      return "row";
    },
    markDecisionUsed: () => true,
    labelDecision: () => true,
  };
  const calibration = [
    {
      model: "m",
      question: "gate",
      options: ["full", "light", "skip"],
      instructions_version: "2",
      temperature: 2,
    },
  ];
  const active = new DecisionCoordinator({
    client,
    config: config("active"),
    calibration,
    recorder,
    repo: "owner/repo",
    now,
  });
  expect(active.effectiveMode("gate")).toBe("active");
  const activeResult = await active.ask("gate", "active", {});
  expect(activeResult).toMatchObject({ mode: "active", rowId: "row", answer: { probs: expect.any(Object) } });
  expect(JSON.parse(rows[0]?.probs_json ?? "null")).toEqual({
    raw: { probs: { full: 0.2, light: 0.2, skip: 0.6 } },
    calibrated: activeResult.answer,
  });

  const calibratedShadow = new DecisionCoordinator({
    client,
    config: config("shadow"),
    calibration,
    recorder,
    repo: "owner/repo",
    now,
  });
  expect(await calibratedShadow.ask("gate", "shadow-calibrated", {})).toEqual({
    mode: "shadow",
    answer: null,
    rowId: "row",
  });
  expect(JSON.parse(rows[1]?.probs_json ?? "null")).toMatchObject({
    raw: { probs: { full: 0.2, light: 0.2, skip: 0.6 } },
    calibrated: { probs: expect.any(Object) },
  });

  const uncalibratedShadow = new DecisionCoordinator({
    client,
    config: config("active"),
    calibration: [],
    recorder,
    repo: "owner/repo",
    now,
  });
  expect(uncalibratedShadow.effectiveMode("gate")).toBe("shadow");
  expect(await uncalibratedShadow.ask("gate", "shadow-raw", {})).toEqual({
    mode: "shadow",
    answer: null,
    rowId: "row",
  });
  expect(JSON.parse(rows[2]?.probs_json ?? "null")).toEqual({
    raw: { probs: { full: 0.2, light: 0.2, skip: 0.6 } },
    calibrated: null,
  });

  unavailable = true;
  expect(await uncalibratedShadow.ask("gate", "null", {})).toEqual({
    mode: "shadow",
    answer: null,
    rowId: "row",
  });
  expect(rows[3]?.probs_json).toBeNull();
});

test("decision coordinator fails open when recording fails and does not call overbudget state", async () => {
  let calls = 0;
  const client = {
    model: "m",
    decide: async () => {
      calls++;
      return {
        answers: { gate: { probs: { full: 1, light: 0, skip: 0 } } },
        latency_ms: 1,
      };
    },
  };
  const warnings: string[] = [];
  const coordinator = new DecisionCoordinator({
    client,
    config: config("shadow"),
    calibration: [],
    recorder: {
      insertDecision: () => {
        throw new Error("disk");
      },
      markDecisionUsed: () => true,
      labelDecision: () => true,
    },
    repo: "owner/repo",
    now,
    warn: (message) => warnings.push(message),
  });
  expect(await coordinator.ask("gate", "a", {})).toMatchObject({ mode: "shadow", rowId: null });
  expect(warnings).toEqual(["decision record failed"]);
  expect(await coordinator.ask("gate", "b", { fixed: "x".repeat(4000) })).toEqual({
    answer: null,
    mode: "off",
    rowId: null,
  });
  expect(await coordinator.ask("gate", "c", { bigint: 1n, callback: () => {} })).toEqual({
    answer: null,
    mode: "off",
    rowId: null,
  });
  expect(calls).toBe(1);
  expect(warnings).toEqual(["decision record failed", "decision state unavailable"]);
});

test("backend and mode off make no decision calls or rows", async () => {
  for (const decisions of [config("off"), config("active", "off")]) {
    let calls = 0;
    const rows: DecisionInput[] = [];
    const coordinator = new DecisionCoordinator({
      client: {
        model: "m",
        decide: async () => {
          calls++;
          return { answers: { gate: { probs: { full: 1, light: 0, skip: 0 } } }, latency_ms: 1 };
        },
      },
      config: decisions,
      calibration: [],
      recorder: {
        insertDecision: (row: DecisionInput) => {
          rows.push(row);
          return "row";
        },
        markDecisionUsed: () => true,
        labelDecision: () => true,
      },
      repo: "owner/repo",
      now,
    });
    expect(await coordinator.ask("gate", "subject", {})).toEqual({ answer: null, mode: "off", rowId: null });
    expect([calls, rows]).toEqual([0, []]);
  }
});

test("decision question-definition/version snapshot", () => {
  expect(DECISION_QUESTIONS).toEqual({
    gate: {
      type: "choice",
      criteria: { full: "Review all changes.", light: "Review reduced scope.", skip: "Skip review." },
      version: "2",
      instructions: "Choose full unless the change is clearly safe for light or skip.",
    },
    second_sample: {
      type: "noul",
      version: "2",
      instructions: "Will a second review sample find a distinct real issue?",
    },
    verify_prefilter: { type: "noul", version: "2", instructions: "Is this review finding real?" },
    reply: {
      type: "choice",
      criteria: {
        accepted: "The author accepts the finding.",
        fixed: "The finding was fixed.",
        instruction: "The reply gives future guidance.",
        open: "No outcome is stated.",
        question: "The reply asks for clarification.",
        rejected: "The author rejects the finding.",
      },
      version: "2",
      instructions: "Classify this review-thread reply by outcome.",
    },
  });
});

test("coordinator shadow records non-null probs_json from local HTTP adapter", async () => {
  const requests: Array<[string, string]> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      const path = new URL(request.url).pathname;
      requests.push([path, request.method]);
      return path === "/health"
        ? Response.json({ model: "health-model" })
        : Response.json({
            answers: {
              gate: { type: "choice", choice: "full", probabilities: { full: 0.7, light: 0.2, skip: 0.1 } },
            },
          });
    },
  });
  const rows: DecisionInput[] = [];
  try {
    const coordinator = new DecisionCoordinator({
      client: new LayaHttpDecisionClient({ url: `http://127.0.0.1:${server.port}` }),
      config: config("shadow"),
      calibration: [],
      recorder: {
        insertDecision: (row) => {
          rows.push(row);
          return "row";
        },
        markDecisionUsed: () => true,
        labelDecision: () => true,
      },
      repo: "owner/repo",
      now,
    });
    expect(await coordinator.ask("gate", "src/a.ts", {})).toEqual({
      answer: null,
      mode: "shadow",
      rowId: "row",
    });
    expect(requests).toEqual([
      ["/health", "GET"],
      ["/route", "POST"],
    ]);
    expect(JSON.parse(rows[0]?.probs_json ?? "null")).toEqual({
      raw: { probs: { full: 0.7, light: 0.2, skip: 0.1 } },
      calibrated: null,
    });
    expect(rows[0]).toMatchObject({ input_tokens: null, truncated: null });
  } finally {
    server.stop(true);
  }
});

test("resolved checkpoint identity takes effect after the first decision call", async () => {
  let model = "laya-http";
  const rows: DecisionInput[] = [];
  const coordinator = new DecisionCoordinator({
    client: {
      get model() {
        return model;
      },
      async decide() {
        model = "checkpoint-a";
        return {
          answers: { gate: { probs: { full: 1, light: 0, skip: 0 } } },
          latency_ms: 1,
          model: "checkpoint-a",
        };
      },
    },
    config: config("active"),
    calibration: [
      {
        model: "checkpoint-a",
        question: "gate",
        options: ["full", "light", "skip"],
        instructions_version: "2",
        temperature: 1,
      },
    ],
    recorder: {
      insertDecision: (row) => {
        rows.push(row);
        return `${rows.length}`;
      },
      markDecisionUsed: () => true,
      labelDecision: () => true,
    },
    repo: "owner/repo",
    now,
  });
  expect(await coordinator.ask("gate", "first", {})).toMatchObject({
    mode: "active",
    answer: { probs: expect.any(Object) },
  });
  expect(rows[0]).toMatchObject({ model: "checkpoint-a", mode: "active" });
  expect(JSON.parse(rows[0]?.probs_json ?? "null")).toMatchObject({
    raw: { probs: { full: 1, light: 0, skip: 0 } },
    calibrated: { probs: expect.any(Object) },
  });
  expect(coordinator.effectiveMode("gate")).toBe("active");
  expect(await coordinator.ask("gate", "second", {})).toMatchObject({
    mode: "active",
    answer: { probs: expect.any(Object) },
  });
});

test("uncalibrated resolved model stays shadow without stale calibration", async () => {
  const rows: DecisionInput[] = [];
  const coordinator = new DecisionCoordinator({
    client: {
      model: "checkpoint-a",
      async decide() {
        return {
          answers: { gate: { probs: { full: 1, light: 0, skip: 0 } } },
          latency_ms: 1,
          model: "checkpoint-b",
        };
      },
    },
    config: config("active"),
    calibration: [
      {
        model: "checkpoint-a",
        question: "gate",
        options: ["full", "light", "skip"],
        instructions_version: "2",
        temperature: 1,
      },
    ],
    recorder: {
      insertDecision: (row) => {
        rows.push(row);
        return "row";
      },
      markDecisionUsed: () => true,
      labelDecision: () => true,
    },
    repo: "owner/repo",
    now,
  });
  expect(await coordinator.ask("gate", "a", {})).toEqual({ answer: null, mode: "shadow", rowId: "row" });
  expect(rows[0]).toMatchObject({ model: "checkpoint-b", mode: "shadow" });
  expect(JSON.parse(rows[0]?.probs_json ?? "null")).toEqual({
    raw: { probs: { full: 1, light: 0, skip: 0 } },
    calibrated: null,
  });
});

test("truncated decisions persist evidence but never route active answers", async () => {
  const rows: DecisionInput[] = [];
  const calibration = [
    {
      model: "onnx",
      question: "gate" as const,
      options: ["full", "light", "skip"],
      instructions_version: "2",
      temperature: 1,
    },
  ];
  const client = {
    model: "onnx",
    async decide() {
      return {
        answers: { gate: { probs: { full: 1, light: 0, skip: 0 } } },
        latency_ms: 4,
        input_tokens: 1016,
        truncated: true,
      };
    },
  };
  const recorder = {
    insertDecision: (row: DecisionInput) => {
      rows.push(row);
      return `${rows.length}`;
    },
    markDecisionUsed: () => true,
    labelDecision: () => true,
  };
  const active = new DecisionCoordinator({
    client,
    config: config("active"),
    calibration,
    recorder,
    repo: "owner/repo",
    now,
  });
  expect(await active.ask("gate", "active", {})).toEqual({ answer: null, mode: "active", rowId: "1" });
  const shadow = new DecisionCoordinator({
    client,
    config: config("shadow"),
    calibration,
    recorder,
    repo: "owner/repo",
    now,
  });
  expect(await shadow.ask("gate", "shadow", {})).toEqual({ answer: null, mode: "shadow", rowId: "2" });
  expect(rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        input_tokens: 1016,
        truncated: true,
        latency_ms: 4,
        probs_json: expect.any(String),
      }),
    ]),
  );
});
