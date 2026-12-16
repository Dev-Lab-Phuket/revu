import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { StateDb, parseReviewedBlobs } from "../../../src/state/db.ts";

const root = await mkdtemp(join(tmpdir(), "revu-pull-reverse-"));
try {
  const cargo = Bun.spawn(["cargo", "test", "-p", "revu-engine", "--locked", "--test", "pull_foundation", "export_pull_state", "--", "--ignored", "--exact"], {
    cwd: resolve(import.meta.dir, "../../.."), env: { ...process.env, REVU_PULL_STATE_ROOT: root },
    stdout: "inherit", stderr: "inherit",
  });
  assert.equal(await cargo.exited, 0);
  const db = await StateDb.open(join(root, "rust.db"));
  try {
    assert.equal(db.diagnostics().userVersion, 32);
    const pr = db.getPrState("owner/pull", 7);
    assert.equal(pr?.last_reviewed_sha, "e".repeat(40));
    assert.equal(pr.last_reviewed_base_sha, "b".repeat(40));
    assert.equal(pr.last_reviewed_tree, "c".repeat(40));
    assert.equal(pr.last_reviewed_profile, "deep");
    assert.equal(pr.summary_comment_id, "101");
    assert.equal(pr.summary_markdown, "rust summary");
    assert.equal(pr.static_pending, false);
    assert.deepEqual(parseReviewedBlobs(pr.reviewed_blobs_json), { "src/moved.rs": "d".repeat(40) });
    assert.deepEqual([...db.postedFingerprints("owner/pull", 7)], ["f".repeat(40)]);
    const ask = db.getRun("rust-ask");
    assert.equal(ask?.status, "completed");
    assert.equal(ask.mode, "ask");
    assert.equal(ask.tokens_est, 64);
    assert.equal(ask.tokens_input, 42);
    assert.equal(ask.cost_usd, 0.1);
    assert.equal(ask.cost_complete, 1);
    assert.equal(ask.successful, 1);
    assert.equal(ask.pid, null);
  } finally { db.close(); }
} finally { await rm(root, { recursive: true, force: true }); }
