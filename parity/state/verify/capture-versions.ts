// Supplemental, source-derived input fixtures for otherwise uncovered user_version values.
// Run after bun parity/state/history/legacy.ts from the root. The foundation's
// Bun-created DBs are the inputs; the untouched TypeScript engine verifies each
// candidate before the original pre-upgrade bytes are published.
import { Database } from "bun:sqlite";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { StateDb } from "../../../src/state/db.ts";
import inventory from "../inventory.json";

const root = await mkdtemp(join(tmpdir(), "revu-history-extra-"));
const history = new URL("../history/fixtures/", import.meta.url);
const fixtures = new URL("../../../crates/revu-engine/tests/fixtures/state_operations/", import.meta.url);
const remove = (table: string, columns: string[]) => columns.map((name) => `ALTER TABLE ${table} DROP COLUMN ${name};`).join("\n");
const adjust: Record<number, string> = {
  3: remove("prs", ["static_pending", "summary_markdown", "last_polled_sha"]) + remove("runs", ["profile", "chunks", "samples", "instance_stats_json"]),
  4: remove("prs", ["last_polled_sha"]) + remove("runs", ["profile", "chunks", "samples", "instance_stats_json"]),
  5: remove("runs", ["profile", "chunks", "samples", "instance_stats_json"]),
  8: remove("runs", ["planned", "completed", "updated_at", "pid", "status", "model_stats_json"]),
  9: remove("runs", ["model_stats_json"]),
  14: remove("runs", ["fix_checks"]),
  18: remove("findings", ["outcome_revision", "outcome_action_id"]) + "DROP TABLE run_inputs;",
  21: "DROP TABLE chunk_results;" + remove("runs", ["chunks_reused"]),
};
try {
  for (const fixture of inventory.fixtures) {
    if (!("source_version" in fixture)) continue;
    const { version, source_version } = fixture;
    const path = join(root, `v${version}.db`);
    await copyFile(fileURLToPath(new URL(`v${source_version}.db`, history)), path);
    const db = new Database(path);
    try {
      if (adjust[version]) db.exec(adjust[version]);
      db.exec(`PRAGMA user_version = ${version}; VACUUM`);
    } finally { db.close(); }
    const original = await readFile(path);
    const upgraded = await StateDb.open(path);
    try {
      if (upgraded.diagnostics().userVersion !== 32 || upgraded.getPrState("owner/repo", 1)?.summary_comment_id !== "summary" || upgraded.getRun("historic")?.tokens_est !== 42)
        throw new Error(`TypeScript v${version} readback mismatch`);
    } finally { upgraded.close(); }
    await writeFile(new URL(`v${version}.db`, fixtures), original);
  }
} finally { await rm(root, { recursive: true, force: true }); }
