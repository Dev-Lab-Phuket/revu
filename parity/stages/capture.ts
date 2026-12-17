import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [reference, output, caseName] = process.argv.slice(2);
const revision = "9edfdfb73dab85e739a73b6014fbc1b9e6d36574";
if (!reference || !output || !caseName || !/^[a-z][a-z0-9-]*$/.test(caseName) ||
  !process.env.HOME || !process.env.REVU_STATE_PATH || !process.env.REVU_CONFIG_PATH) {
  throw new Error("run through parity/stages/capture.sh");
}
if (execFileSync("git", ["-C", reference, "rev-parse", "HEAD"], { encoding: "utf8" }).trim() !== revision) {
  throw new Error("wrong reference revision");
}
const load = (file: string) => import(pathToFileURL(join(reference, "src", file)).href);
// Capture cases are local, checked-in modules. No request may reach a network provider.
globalThis.fetch = async () => { throw new Error("network disabled during parity capture"); };
if (caseName === "reverse-state") {
  const { verifyRustState } = await import("./state/reverse.ts");
  await verifyRustState(load, output);
} else {
  const lane = caseName === "pack-review" ? "pack_review" : caseName === "verify-filter" ? "verify_filter" : undefined;
  const { capture } = await import(lane ? `./${lane}/capture.ts` : `./support/${caseName}.ts`);
  const fixture = await capture({ reference, load });
  await Bun.write(output, JSON.stringify({ revision, ...fixture }, null, 2) + "\n");
}
