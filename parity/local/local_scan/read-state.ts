// bun parity/local/local_scan/read-state.ts <disposable-state.db> <repo>
// Read the reference scan row shape from a Rust-written, test-owned database.
import { isAbsolute } from "node:path";
import { StateDb } from "../../../src/state/db.ts";

const [file, repo] = process.argv.slice(2);
if (!file || !isAbsolute(file) || !repo) {
  throw new Error("usage: bun parity/local/local_scan/read-state.ts <absolute test database> <repo>");
}
const db = await StateDb.open(file);
try {
  console.log(JSON.stringify(db.listScanFindings(repo)));
} finally {
  db.close();
}
