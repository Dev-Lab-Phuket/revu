// Run from any directory: bun /path/to/revu/parity/state/verify/reverse.ts
import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Database } from "bun:sqlite";
import { StateDb } from "../../../src/state/db.ts";

const root = await mkdtemp(join(tmpdir(), "revu-rust-state-"));
const workspace = fileURLToPath(new URL("../../../", import.meta.url));
try {
  const child = Bun.spawn(["cargo", "test", "--locked", "-p", "revu-engine", "--test", "state_parity_seed", "--", "--ignored", "--exact", "export_rust_state"], {
    cwd: workspace,
    env: { ...process.env, REVU_PARITY_SEED_ROOT: root },
    stdout: "inherit",
    stderr: "inherit",
  });
  assert.equal(await child.exited, 0, "Rust state seed failed");
  const path = join(root, "rust.db");
  assert.ok((await stat(path)).size > 0, "Rust state seed did not produce a populated database");
  // This file belongs to this script; an ordinary SQLite connection may
  // initialize disposable WAL sidecars before the TypeScript open.
  const raw = new Database(path);
  try {
    assert.deepEqual(raw.query("PRAGMA user_version").get(), { user_version: 32 }, "Rust must have created the current schema before TypeScript opens it");
  } finally { raw.close(); }
  const db = await StateDb.open(path);
  try {
    assert.equal(db.diagnostics().userVersion, 32);
    const pr = db.getPrState("Owner/Parity", 7);
    assert.equal(pr?.last_reviewed_sha, "b".repeat(40));
    assert.equal(pr.summary_comment_id, "101");
    assert.equal(pr.summary_markdown, "Rust generated");
    assert.equal(pr.static_pending, true);
    const run = db.getRun("rust-seeded-run");
    assert.equal(run?.status, "completed");
    assert.equal(run.tokens_est, 42);
    assert.equal(run.findings_n, 1);
    assert.equal(run.successful, 1);
    assert.equal(run.pid, null);
    const fingerprint = "a".repeat(40);
    assert.deepEqual([...db.postedFingerprints("Owner/Parity", 7)], [fingerprint]);
    const finding = db.lookupFeedbackState({ repo: "Owner/Parity", pr: 7, fingerprint });
    assert.equal(finding?.comment_id, "102");
    assert.equal(finding.thread_id, "103");
    assert.equal(finding.file, "src/example.rs");
    assert.equal(finding.line, 9);
    assert.equal(finding.rule_id, "parity-rule");
    assert.equal(finding.outcome, "open");
    console.log("TypeScript opened and verified Rust-seeded state schema v32");
  } finally { db.close(); }
} finally { await rm(root, { recursive: true, force: true }); }
