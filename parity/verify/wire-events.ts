// Separate live TypeScript interoperability gate; Rust acceptance tests do not invoke Bun.

import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { OutputEvent } from "../../src/output/protocol.ts";
import { StateDb } from "../../src/state/db.ts";

const root = await mkdtemp(join(await realpath(tmpdir()), "revu-wire-events-"));
const workspace = fileURLToPath(new URL("../../", import.meta.url));
const path = join(root, "events.db");
const ts = "2025-02-03T04:05:06.789Z";
const events = (run_id: string): OutputEvent[] => [
  { type: "run.skipped", reason: "first é", ts, run_id },
  { type: "run.skipped", reason: "second 🦊", ts, run_id },
  {
    type: "task.completed",
    reviewer: "correctness",
    chunk: 0,
    sample: 0,
    completed: 1,
    total: 1,
    duration_ms: 0,
    findings_n: 0,
    remaining_est_ms: 0,
    cost_usd: 1.9317589319748704e-10,
    ts,
    run_id,
  },
  { type: "run.completed", stats: { findings_n: 0, bench_recall: 0.000001 }, exit_code: 0, ts, run_id },
];
const readRows = (runId: string) => {
  // A normal SQLite connection can initialize disposable WAL sidecars.
  const db = new Database(path);
  try {
    return db
      .query("SELECT sequence, event_json FROM run_events WHERE run_id = ? ORDER BY sequence")
      .all(runId);
  } finally {
    db.close();
  }
};

try {
  const seed = await StateDb.open(path);
  try {
    for (const event of events("ts-run")) seed.appendOutputEvent(event);
  } finally {
    seed.close();
  }
  const before = readRows("ts-run");
  assert.deepEqual(
    before,
    events("ts-run").map((event, i) => ({ sequence: i + 1, event_json: JSON.stringify(event) })),
  );
  const child = Bun.spawn(
    [
      "cargo",
      "test",
      "--locked",
      "-p",
      "revu-engine",
      "--test",
      "wire_event_storage",
      "--",
      "--ignored",
      "--exact",
      "exchange_wire_events",
    ],
    {
      cwd: workspace,
      env: { ...process.env, REVU_WIRE_EVENT_ROOT: root },
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  assert.equal(await child.exited, 0, "Rust event read/write failed");
  assert.deepEqual(readRows("ts-run"), before, "Rust must not rewrite TypeScript rows");
  assert.deepEqual(
    readRows("rust-run"),
    events("rust-run").map((event, i) => ({ sequence: i + 1, event_json: JSON.stringify(event) })),
  );
  const reader = await StateDb.open(path);
  try {
    const expected = events("rust-run").map((event, i) => ({ sequence: i + 1, event }));
    const actual = reader.listOutputEvents("rust-run");
    assert.deepEqual(actual, expected);
    assert.equal(JSON.stringify(actual), JSON.stringify(expected));
    assert.deepEqual(reader.listOutputEvents("rust-run", { after: 1, limit: 1 }), expected.slice(1, 2));
  } finally {
    reader.close();
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
