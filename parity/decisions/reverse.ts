// bun parity/decisions/reverse.ts <isolated Rust-written fixture> <decision id>
import { isAbsolute } from "node:path";
import { StateDb } from "../../src/state/db.ts";

const [path, id] = process.argv.slice(2);
if (!path || !isAbsolute(path) || !id) throw new Error("expected an absolute isolated fixture path and decision id");
const state = await StateDb.open(path);
try {
  const row = state.getDecision(id);
  if (row?.state_json !== '{"from":"rust"}' || row.label !== "true" || row.label_source !== "teacher" || !row.used || row.latency_ms !== 9)
    throw new Error("TypeScript readback of Rust decision did not match");
  if (state.getDecision("at")?.label !== "light") throw new Error("original TypeScript decision missing");
  console.log("TypeScript readback of Rust decision passed");
} finally {
  state.close();
}
