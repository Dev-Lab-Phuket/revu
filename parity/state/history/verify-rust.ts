// Explicitly pass the path of a disposable Rust-created database.
// Copy its closed main database into an owned root before calling the oracle.
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateDb } from "../../../src/state/db.ts";

const input = process.argv[2];
if (!input) throw new Error("Usage: bun parity/state/history/verify-rust.ts RUST_CREATED_DB");
const root = await mkdtemp(join(tmpdir(), "revu-verify-rust-"));
try {
  const path = join(root,"rust.db");
  await cp(input,path);
  const db = await StateDb.open(path);
  try {
    if (db.diagnostics().userVersion !== 32) throw new Error("Unexpected Rust database version");
  } finally { db.close(); }
} finally { await rm(root,{recursive:true,force:true}); }
