import assert from "node:assert/strict";
import { isAbsolute, basename } from "node:path";
import { Database } from "bun:sqlite";

export async function verifyRustState(load: (path: string) => Promise<any>, path: string) {
  if (!isAbsolute(path) || basename(path) !== "rust-stages-fixture.sqlite") {
    throw new Error("expected the isolated Rust-written stage fixture");
  }
  const db = new Database(path, { readonly: true, create: false });
  try {
    assert.equal(db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version, 32);
    const rows = db.query("SELECT reviewer, variant, provenance_json FROM reviewer_instances ORDER BY chunk").all();
    assert.deepEqual(rows, [
      { reviewer: "correctness", variant: null, provenance_json: null },
      { reviewer: "guidelines", variant: "low", provenance_json: '{"location":{"file":"src/example.ts","ranges":[{"start":1,"end":2}],"owned_added":[]}}' },
    ]);
  } finally {
    db.close();
  }
  const { StateDb } = await load("state/db.ts");
  const state = await StateDb.openReadOnly(path);
  try {
    const repo = "fixture/revu";
    const model = "fixture/model";
    const gate = state.lookupGateVerdict({ repo, path: "src/example.ts", model, blob_id: "a".repeat(40),
      prompt_hash: "b".repeat(64), diff_hash: "c".repeat(64) });
    assert.equal(gate?.treatment, "light");
    assert.equal(gate?.reason, "fixture gate evidence");
    const verdict = state.lookupVerdict({ repo, model, fingerprint: "a".repeat(40), head_line_text_hash: "b".repeat(40) });
    assert.equal(verdict?.verdict, "real");
    assert.equal(verdict?.final_receipt_digest, "receipt");
    assert.deepEqual(state.verdictAccounting(repo), { count: 1, byVerdict: { real: 1, false: 0, unsure: 0 } });
    const instances = state.getRun("fixture-run")?.instances;
    assert.equal(instances?.length, 2);
    assert.equal(instances[0].provenance, undefined);
    assert.deepEqual(instances[1].provenance?.location, { file: "src/example.ts", ranges: [{ start: 1, end: 2 }], owned_added: [] });
  } finally {
    state.close();
  }
  console.log("Pinned TypeScript read Rust stage memos and provenance at schema v32");
}
