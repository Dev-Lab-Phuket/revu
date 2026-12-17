import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateDb, serializeReviewedBlobs } from "../../../src/state/db.ts";
import { selectCostGuard } from "../../../src/cost-guard.ts";

const repo = "Owner/Pull";
const model = "fixture/ask";
const stamp = "2026-01-01T00:00:00.000Z";
const root = await mkdtemp(join(tmpdir(), "revu-pull-state-"));
try {
  const path = join(root, "seed.db");
  const state = await StateDb.open(path);
  try {
    state.startRun({ id: "seed-post", repo, pr: 7, mode: "pr", started_at: stamp });
    state.recordSuccessfulPost({ repo, pr: 7, head_sha: "a".repeat(40), summary_comment_id: "100",
      run_id: "seed-post", findings: [], finished_at: stamp, static_pending: true,
      profile: "standard", summary_markdown: "seed summary", continuity: {
        base_sha: "b".repeat(40), tree_sha: "c".repeat(40), blobs_json: serializeReviewedBlobs({ "src/fixture.rs": "d".repeat(40) }),
      },
    });
    for (const [id, rowRepo, mode, idModel, status, complete, price] of [
      ["low", repo, "ask", model, "completed", true, 0.25],
      ["high", repo, "ask", model, "completed", true, 0.75],
      ["other-repo", "owner/other", "ask", model, "completed", true, 99],
      ["other-model", repo, "ask", "fixture/other", "completed", true, 99],
      ["other-mode", repo, "pr", model, "completed", true, 99],
      ["failed", repo, "ask", model, "failed", true, 99],
      ["unpriced", repo, "ask", model, "completed", false, 99],
      ["null-price", repo, "ask", model, "completed", true, null],
    ] as const) {
      state.startRun({ id, repo: rowRepo, pr: 7, mode, started_at: stamp, models: { ask: idModel } });
      state.finishRun(id, { status, finished_at: stamp, cost_complete: complete, cost_usd: price });
    }
    const cost = state.estimatedAskCost({ repo, model });
    assert.equal(cost, 0.75);
    const guard = (estimatedCost: number) => selectCostGuard({ planned: 1, maxPlannedRuns: 1, estimatedCost, maxCost: 0.5 }) ?? null;
    await writeFile(join(import.meta.dir, "ask-guard.json"), `${JSON.stringify({ cost, metered: guard(cost), subscription: guard(0) })}\n`);
  } finally {
    state.close();
  }
  const sql = new Database(path);
  try {
    sql.exec("PRAGMA journal_mode = DELETE");
    // StateDb uses the current time for PR freshness even with fixed run timestamps.
    sql.run("UPDATE prs SET updated_at = ?", [stamp]);
  } finally { sql.close(); }
  await writeFile(join(import.meta.dir, "seed.db"), await readFile(path));
} finally {
  await rm(root, { recursive: true, force: true });
}
