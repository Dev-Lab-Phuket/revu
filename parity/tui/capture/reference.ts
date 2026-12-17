import { Database } from "bun:sqlite";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readAllEvents } from "../../../src/cli/tui.ts";
import { JsonEventSink, toOutputStats } from "../../../src/output/protocol.ts";
import { StateDb } from "../../../src/state/db.ts";
import { replayStoredEvents } from "../../../src/tui/events.ts";

const output = process.argv[2];
const state = process.env.REVU_STATE_PATH;
if (!output || !process.env.XDG_STATE_HOME || state !== join(process.env.XDG_STATE_HOME, "history.db")) {
  throw new Error("run this capture through generate.ts");
}
const id = "fixture-tui-history";
const repo = "owner/repo";
const stamp = "2026-09-06T00:00:00.000Z";
const total = 1001;
const counts = { planned: total, completed: total, successful: total, failed: 0 };
const lines: string[] = [];
const db = await StateDb.open();
try {
  db.startRun({ id, repo, mode: "branch", profile: "standard", started_at: stamp, planned: total });
  const sink = new JsonEventSink({
    runId: id, now: () => stamp, write: line => lines.push(line),
    persist: event => db.appendOutputEvent(event),
    warn: message => { throw new Error(message); },
  });
  sink.emit({ type: "run.started", mode: "branch", repo, profile: "standard", reason: "selected",
    plan: { chunks: total, reviewers: ["correctness"], samples: { correctness: 1, guidelines: 0, security: 0 }, review_runs: total } });
  sink.emit({ type: "stage.started", stage: "review" });
  for (let chunk = 1; chunk <= total; chunk++) {
    sink.emit({ type: "task.completed", reviewer: "correctness", chunk, sample: 1,
      duration_ms: 5, findings_n: 0, completed: chunk, total, remaining_est_ms: (total - chunk) * 5 });
  }
  sink.emit({ type: "stage.completed", stage: "review", duration_ms: total * 5 });
  sink.emit({ type: "run.completed", stats: toOutputStats({ ...counts, findings_n: 0, tokens_est: 2002 }), exit_code: 0 });
  db.finishRun(id, { ...counts, finished_at: stamp, findings_n: 0, tokens_est: 2002 });
  const events = readAllEvents(db, id);
  if (events.length !== lines.length || events.some((row, i) =>
    row.sequence !== i + 1 || JSON.stringify(row.event) !== lines[i])) {
    throw new Error("stored and live event histories differ");
  }
  const run = db.getRun(id);
  if (!run) throw new Error("missing stored run");
  const { planned, completed, successful, failed, status, tokens_est } = run;
  await writeFile(join(output, "events.ndjson"), `${lines.join("\n")}\n`, { flag: "wx" });
  const reducer = replayStoredEvents(events);
  await writeFile(join(output, "expected.json"), `${JSON.stringify({
    id, events: events.length, run: { planned, completed, successful, failed, status, tokens_est },
    reducer: { stages: reducer.stages, review: reducer.review, verifier: reducer.verifier,
      tasks: reducer.tasks.length, terminal: reducer.terminal },
  }, null, 2)}\n`, { flag: "wx" });
} finally {
  db.close();
}

// Export a self-contained database; WAL/SHM remain in capture-owned scratch.
const source = new Database(state);
try {
  source.query("VACUUM INTO ?").run(join(output, "history.db"));
} finally {
  source.close();
}
