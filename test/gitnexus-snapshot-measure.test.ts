import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

test.each([
  { status: "ready", changedFiles: [] },
  { status: "unavailable", changedFiles: [] },
  { status: "ready", changedFiles: ["src/math.js", "src/alias.js", "vendor/sub"] },
])("measurement cleanup accounting stays private: %j", async ({ status, changedFiles }) => {
  // Execute only the trusted harness reporting loop with offline boundary adapters.
  const source = await readFile(new URL("./gitnexus-snapshot-measure.ts", import.meta.url), "utf8");
  const body = source
    .slice(source.indexOf("const reports: unknown[] = [];"))
    .replace("const reports: unknown[] = [];", "const reports = [];");
  const javascript = new Bun.Transpiler({ loader: "ts" }).transformSync(body);
  const records = new Map<string, string>();
  const retained = "/private/owned/retained-snapshot";
  const logs: string[] = [];
  const execute = new Function(
    "prepareGitNexusSnapshot",
    "git",
    "writeFile",
    "rm",
    "join",
    "root",
    "source",
    "sourceRepo",
    "base",
    "head",
    "tree",
    "changedFiles",
    "freemem",
    "loadavg",
    "runSnapshotProcess",
    "console",
    `return (async () => { ${javascript} })();`,
  );
  await execute(
    async (input: { changed_files: string[] }, options: { onCleanupWarning: (note: string) => void }) => {
      expect(input.changed_files).toEqual(changedFiles.length ? [...changedFiles] : ["src/math.js"]);
      options.onCleanupWarning(`retained artifact: ${retained}`);
      return status === "ready"
        ? { status, binding: { dispose: async () => [`retained artifact: ${retained}/disposal`] } }
        : { status, code: "timeout", detail: "stable public failure" };
    },
    async (args: string[]) => (args.includes("rev-parse") ? "tree" : ""),
    async (path: string, value: string) => {
      records.set(path, value);
    },
    async () => {},
    join,
    "/measurement",
    "/measurement/source",
    "/fixture",
    "base",
    "head",
    "tree",
    changedFiles,
    () => 1,
    () => [0, 0, 0],
    () => {
      throw Error("no analyzer execution expected");
    },
    { log: (value: string) => logs.push(value) },
  );
  for (let trial = 0; trial < 3; trial++) {
    const record = JSON.parse(records.get(`/measurement/trial-${trial}.json`) ?? "null");
    expect(record.preparationWarnings).toEqual([`retained artifact: ${retained}`]);
    expect(record.disposal).toHaveLength(status === "ready" ? 1 : 0);
  }
  const publicJson = records.get("/measurement/provenance.json") ?? "";
  for (const serialized of [publicJson, ...logs]) {
    expect(serialized).not.toContain(retained);
    expect(serialized).not.toContain("preparationWarnings");
    const report = JSON.parse(serialized);
    expect(report.reports.map((trial: { cleanupWarnings: number }) => trial.cleanupWarnings)).toEqual(
      Array(3).fill(status === "ready" ? 2 : 1),
    );
  }
});
