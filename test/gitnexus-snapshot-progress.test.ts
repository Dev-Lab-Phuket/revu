import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSnapshotProcess } from "../src/context/gitnexus-snapshot-process.ts";
import { type SnapshotProgress, snapshotProgressStream } from "../src/context/gitnexus-snapshot-progress.ts";

const encode = (s: string) => new TextEncoder().encode(s);
const frame = (label: string, percent = 20) => `\x1b[2K\r  █░ ${percent}% | ${label}\r`;
test("non-TTY frame split through UTF8/ANSI projects only fixed metadata", () => {
  const values: SnapshotProgress[] = [];
  const stream = snapshotProgressStream((v) => values.push(v));
  const bytes = encode(
    frame("Scanning repository... (private/path)") + frame("Parsing chunks 1-4/10... (Parsing...)"),
  );
  for (const byte of bytes) expect(stream(new Uint8Array([byte]))).toBe("");
  stream();
  expect(values).toHaveLength(2);
  expect(values[1]).toMatchObject({ phase: "parsing", percent: 20, advanced: true });
  expect(JSON.stringify(values)).not.toContain("private");
});
test("elapsed redraw is not advancement; phase/count progress is", () => {
  const clock = spyOn(performance, "now");
  let time = 0;
  clock.mockImplementation(() => time);
  try {
    const values: SnapshotProgress[] = [];
    const stream = snapshotProgressStream((v) => values.push(v));
    stream(encode(frame("Resolving types (Dart [1/2] — analyzing types)")));
    time = 2000;
    stream(encode(frame("Resolving types (Dart [1/2] — analyzing types) (2s)")));
    time = 4000;
    stream(encode(frame("Resolving types (Dart [1/2] — analyzing types)", 21)));
    expect(values.map((v) => v.advanced)).toEqual([true, false, true]);
    expect(values[1]?.elapsedMs).toBe(2000);
  } finally {
    clock.mockRestore();
  }
});
test("malicious/unrecognized labels remain private ordinary bounded output", () => {
  const values: SnapshotProgress[] = [];
  const stream = snapshotProgressStream((v) => values.push(v));
  expect(stream(encode(frame("https://private.invalid/secret")))).toContain("secret");
  expect(values).toEqual([]);
  expect(() => stream(encode("x".repeat(4097)))).toThrow("output");
});
async function processFixture(source: string, options: Record<string, unknown> = {}) {
  const root = await mkdtemp(join(tmpdir(), "revu-progress-test-"));
  const file = join(root, "child.js");
  try {
    await writeFile(file, source);
    return await runSnapshotProcess({
      argv: [process.execPath, file],
      cwd: root,
      env: { PATH: Bun.env.PATH },
      deadlineAt: Number.POSITIVE_INFINITY,
      waitForCompletion: true,
      maxOutputBytes: 1024,
      ...options,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
test("repeated recognized redraws beyond capture cap drain without a cutoff", async () => {
  const result = await processFixture(
    `for(let i=0;i<3000;i++)process.stderr.write(${JSON.stringify(frame("Resolving types (2s)"))}); console.log("ok");`,
  );
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toBe("ok\n");
  expect(result.stderr).toBe("");
});
test("ordinary analyzer output still fails closed at combined cap", async () => {
  await expect(processFixture('console.log("x".repeat(2000))')).rejects.toThrow("output");
});
test("explicit caller deadline remains respected in completion mode", async () => {
  await expect(processFixture("setInterval(()=>{},1000)", { deadlineAt: Date.now() + 100 })).rejects.toThrow(
    "deadline",
  );
});
test("silent TERM-ignoring analyzer waits until caller cancellation and settles", async () => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 150);
  try {
    await expect(
      processFixture('process.on("SIGTERM",()=>{});setInterval(()=>{},1000)', { signal: controller.signal }),
    ).rejects.toThrow("aborted");
  } finally {
    clearTimeout(timer);
  }
});

test("chunk counters advance without percent change and elapsed redraw does not", () => {
  const values: SnapshotProgress[] = [];
  const stream = snapshotProgressStream((value) => values.push(value));
  stream(encode(frame("Parsing chunks 1-4/10... (done)")));
  stream(encode(frame("Parsing chunks 1-4/10... (done) (4s)")));
  stream(encode(frame("Parsing chunks 5-8/10... (done)")));
  expect(values.map((value) => value.completed)).toEqual([4, 8]);
  expect(values.every((value) => value.advanced)).toBe(true);
});

// Complete labels copied from the pinned emitters, not permissive prefix fixtures.
const pinnedLabels = [
  "Scanning repository... (lib/a (copy).ts)",
  "Repository scanned successfully",
  "Analyzing project structure...",
  "Project structure analyzed",
  "Parsing 10 files in 2 chunks...",
  "Parsing chunks 1-4/10... (Parsing...)",
  "Parsing chunk 1/10... (done)",
  "Parsing chunk 1/10 (cache)...",
  "Resolving types",
  "Resolving types (complete)",
  "Resolving types (Dart, 1,234 files)",
  "Resolving types (Dart [1/2] — extracting 1/4 files)",
  "Resolving types (Dart [1/2] — analyzing types)",
  "Resolving types (Dart — resolving references)",
  "Resolving types (Dart — linking symbols)",
  "Computing method resolution order...",
  "Resolving dependency-injection edges...",
  "Detecting code communities...",
  "Building graph for community detection...",
  "Running Leiden on 10 nodes, 20 edges (filtered from 30 symbols)...",
  "Found 2 communities...",
  "Creating membership edges...",
  "Community detection complete!",
  "Detecting execution flows...",
  "Finding entry points...",
  "Found 3 entry points, tracing flows...",
  "Tracing entry point 1/3...",
  "Found 4 traces, deduplicating...",
  "Deduped 4 → 3 unique endpoint pairs",
  "Creating 3 process nodes...",
  "Process detection complete!",
  "Streaming CSVs to disk...",
  "Loading into LadybugDB...",
  "Loading nodes 1/3: File (1,234 rows)",
  "Loading edges: 1,234 across 3 CSV files",
  "Loading edges: 1/3 files (File -> Function)",
  "Skipping search indexes...",
  "Search indexes skipped (explicitly disabled)",
  "Saving metadata...",
  "Done",
];
test.each(pinnedLabels)("complete pinned label drains: %s", (label) => {
  for (const suffix of ["", " (4s)", " (2m 3s)", " (1h 2m)"]) {
    const values: SnapshotProgress[] = [];
    const stream = snapshotProgressStream((value) => values.push(value));
    expect(stream(encode(frame(label + suffix)))).toBe("");
    expect(values).toHaveLength(1);
  }
});
test.each(pinnedLabels)("recognized prefix with trailing payload is ordinary: %s", (label) => {
  const values: SnapshotProgress[] = [];
  const stream = snapshotProgressStream((value) => values.push(value));
  expect(stream(encode(frame(`${label} FORGED`)))).toContain("FORGED");
  expect(stream(encode(frame(`${label} (4s) FORGED`)))).toContain("FORGED");
  expect(values).toEqual([]);
});
test("forged prefix frames consume ordinary process output cap", async () => {
  await expect(
    processFixture(
      `for(let i=0;i<100;i++)process.stderr.write(${JSON.stringify(frame("Saving metadata... FORGED"))});`,
    ),
  ).rejects.toThrow("output exceeded");
});
