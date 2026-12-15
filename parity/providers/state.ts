import assert from "node:assert/strict";
import { copyFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { StateDb } from "../../src/state/db.ts";
import type { Finding } from "../../src/types.ts";

const mode = Bun.argv[2];
const fixture = fileURLToPath(new URL("../../crates/revu-engine/tests/fixtures/providers_state/typescript.db", import.meta.url));
const path = mode === "capture" ? join(process.env.TMPDIR!, "typescript.db") : Bun.argv[3];
assert.ok(path?.startsWith("/"));
const finding: Finding = { id: "a".repeat(40), source: "correctness", kind: "bug", severity: "medium", file: "./src\\main.rs", line: 7, rule_id: "fixture-rule", title: "Fixture", body: "Fixture", confidence: 1, verdict: "real" };
if (mode === "capture") {
  const db = await StateDb.open(path);
  try {
    assert.equal(db.diagnostics().userVersion, 32);
    db.setRepoInstallation("Example/Project", 41);
    db.retainOutcome("Example/Project", finding, "accepted");
    await Bun.write(new URL("../../crates/revu-engine/tests/fixtures/providers_state/recall.json", import.meta.url), `${JSON.stringify(db.recallOutcomes("EXAMPLE/PROJECT", ["fixture-rule"], 1), null, 2)}\n`);
  } finally { db.close(); }
  // Installation and retention timestamp their rows with the real clock.
  // Normalize only those timestamps before saving the database fixture.
  const { Database } = await import("bun:sqlite");
  const raw = new Database(path);
  try {
    const stamp = "2026-01-02T03:04:05.000Z";
    raw.run("UPDATE github_installations SET updated_at = ?", [stamp]);
    raw.run("UPDATE prs SET updated_at = ?", [stamp]);
    raw.run("UPDATE findings SET posted_at = ?, outcome_at = ?", [stamp, stamp]);
    raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    raw.exec("PRAGMA journal_mode = DELETE");
  } finally { raw.close(); }
  await copyFile(path, fixture);
} else {
  assert.equal(mode, "verify");
  const db = await StateDb.open(path);
  try {
    assert.equal(db.diagnostics().userVersion, 32);
    assert.equal(db.getRepoInstallation("EXAMPLE/Project"), 52);
    assert.deepEqual(db.recallOutcomes("Example/Project", ["fixture-rule"], 1), [{
      id: finding.id, text: "Outcome: fixed\nFile: src/main.rs:7\nRule: fixture-rule\nSeverity: medium", score: 1,
      tags: ["file:src/main.rs", "rule:fixture-rule", "outcome:fixed"], source: "review",
    }]);
    console.log("TypeScript reopened and verified Rust provider state (schema v32)");
  } finally { db.close(); }
}
