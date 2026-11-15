import { writeFileSync } from "node:fs";
import { join } from "node:path";
export const nativeCodexFetch = globalThis.fetch;
export async function loadCodexOAuthSdk(): Promise<never> {
  throw new Error("offline fixture forbids OAuth");
}
export async function inspectCodexSdk(): Promise<never> {
  const home = process.env.HOME;
  if (!home) throw new Error("fixture home required");
  let tick = 0;
  setInterval(() => writeFileSync(join(home, "worker-heartbeat"), String(++tick)), 10);
  return await new Promise<never>(() => {});
}
