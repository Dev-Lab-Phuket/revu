import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { validateCachedGroupCorrespondence } from "../../../src/input/chunk-cache.ts";
import { StateDb } from "../../../src/state/db.ts";

// A lane-owned Rust exporter must write the supplied row under a distinct run id.
// This script never opens the caller's database in place.
const [database, runId] = process.argv.slice(2);
if (!database || !runId) throw new Error("usage: bun parity/cache/seed/reverse.ts RUST_DB RUST_RUN_ID");
const fixture = JSON.parse(await readFile(join(import.meta.dir, "cache.json"), "utf8"));
if (runId === fixture.hit.run_id) throw new Error("expected a Rust writer run id, not the TypeScript seed id");
const root = await mkdtemp(join(tmpdir(), "revu-cache-reverse-"));
try {
  const file = join(root, "rust.db");
  await copyFile(database, file);
  // The exporter must close/checkpoint the DB before invoking this script.
  const state = await StateDb.openReadOnly(file);
  try {
    const hit = state.getChunkResult(fixture.key_input.repo, fixture.cases.valid, fixture.now_ms);
    if (
      !hit || hit.run_id !== runId || hit.group.version !== 2 ||
      !validateCachedGroupCorrespondence(hit.group, fixture.key_input.task_ids) ||
      !isDeepStrictEqual(hit.group, fixture.hit.group) || !isDeepStrictEqual(hit.usage, fixture.hit.usage)
    ) throw new Error("TypeScript did not reuse the expected Rust-written cache row");
    console.log(`TypeScript reused Rust-written cache row: ${hit.chunk_key}`);
  } finally {
    state.close();
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
