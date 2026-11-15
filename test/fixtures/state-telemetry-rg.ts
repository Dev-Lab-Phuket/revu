import { readFile } from "node:fs/promises";

// A narrow rg --json stand-in for the state telemetry round-trip, not a search implementation.
const args = Bun.argv.slice(2);
const separator = args.indexOf("--");
const pattern = args[separator + 1];
const path = args[separator + 2];
if (!args.includes("--json") || separator < 0 || pattern !== "other" || !path?.endsWith("/src/b.ts")) {
  throw new Error("unexpected state telemetry grep arguments");
}
const text = await readFile(path, "utf8");
if (!text.includes(pattern)) process.exit(1);
console.log(
  JSON.stringify({
    type: "match",
    data: { path: { text: path }, lines: { text }, line_number: 1 },
  }),
);
