import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { atomicAuth, authPath, readAuth } from "../../scripts/check-openai-codex/auth.ts";

const [home] = process.argv.slice(2);
if (!home) throw new Error("fixture home required");
const snapshot = await readAuth(authPath(home), home);
writeFileSync(join(home, "checker-ready"), "ready");
const until = Date.now() + 5000;
while (!existsSync(join(home, "checker-release"))) {
  if (Date.now() > until) throw new Error("checker barrier timeout");
  await Bun.sleep(10);
}
// Offline equivalent of the G1 read/refresh/persist lifecycle: no SDK or network.
await atomicAuth(
  authPath(home),
  { ...snapshot, access: "checker-rotated", refresh: "checker-refresh" },
  home,
);
