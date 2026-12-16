import assert from "node:assert/strict";
import { StateDb } from "../../../src/state/db.ts";

// Called on the isolated state path created by an actual Rust CLI abort.
const path = process.argv[2];
assert.ok(path && await Bun.file(path).exists());
const state = await StateDb.open(path);
try {
  const row = state.listRuns().find((item) => item.mode === "ask");
  assert.equal(row?.status, "aborted");
  assert.ok(row);
  const receipt = state.getRun(row.id);
  assert.ok(receipt);
  assert.equal(receipt.pid, null);
  assert.equal(receipt.completed, 1);
  assert.equal(receipt.successful, 0);
  assert.equal(receipt.failed, 0);
  assert.equal(receipt.tokens_est, 0);
  assert.equal(receipt.tokens_input, 8);
  assert.equal(receipt.tokens_cache_read, 2);
  assert.equal(receipt.tokens_cache_write, 0);
  assert.equal(receipt.tokens_output, 3);
  assert.equal(receipt.tokens_reasoning, 1);
  assert.equal(receipt.cost_usd, 0.000034);
  assert.equal(receipt.cost_complete, 1);
  const [attempt] = JSON.parse(receipt.stage_attempts_json ?? "[]");
  assert.equal(attempt.usage_complete, true);
  assert.equal(attempt.usage_detail_complete, false);
} finally {
  state.close();
}
