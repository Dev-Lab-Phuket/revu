import { expect, test } from "bun:test";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAndApplyScanFindings } from "../src/scan/apply-resolution.ts";
import type { ScanFindingRow } from "../src/state/db.ts";

async function git(cwd: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(err);
  return out.trim();
}
const oid = (c: string) => c.repeat(40);
const row = (overrides: Partial<ScanFindingRow> = {}): ScanFindingRow => ({
  id: "id",
  repo: "repo",
  fingerprint: "fp",
  first_run_id: "old",
  last_run_id: "old",
  first_seen_head: oid("h"),
  last_seen_head: oid("h"),
  original_path: "old.ts",
  original_blob: oid("o"),
  original_line: 2,
  original_end_line: null,
  current_path: "a.ts",
  current_blob: oid("a"),
  current_line: 2,
  current_end_line: null,
  rule_id: "r",
  source: "correctness",
  kind: "bug",
  severity: "high",
  title: "t",
  body: "b",
  suggestion: null,
  confidence: 1,
  verdict: "real",
  owner: "@o",
  owner_source: "codeowners",
  status: "open",
  created_at: "x",
  updated_at: "x",
  fixed_at: null,
  issue_number: 1,
  issue_url: "https://x",
  issue_state: "open",
  ...overrides,
});

test("applies only renamed and deleted fates from a verified git diff", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "revu-scan-apply-"));
  try {
    await git(cwd, ["init", "-q"]);
    await git(cwd, ["config", "user.email", "test@example.com"]);
    await git(cwd, ["config", "user.name", "Test"]);
    await writeFile(join(cwd, "a.ts"), "one\ntwo\n");
    await writeFile(join(cwd, "old.ts"), "stable\n".repeat(100));
    await writeFile(join(cwd, "gone.ts"), "gone\n");
    await git(cwd, ["add", "."]);
    await git(cwd, ["commit", "-qm", "initial"]);
    const base = await git(cwd, ["rev-parse", "HEAD"]);
    const aBlob = await git(cwd, ["rev-parse", `${base}:a.ts`]);
    const oldBlob = await git(cwd, ["rev-parse", `${base}:old.ts`]);
    const goneBlob = await git(cwd, ["rev-parse", `${base}:gone.ts`]);
    await rename(join(cwd, "old.ts"), join(cwd, "renamed.ts"));
    await writeFile(join(cwd, "renamed.ts"), `${"stable\n".repeat(99)}changed\n`);
    await rm(join(cwd, "gone.ts"));
    await git(cwd, ["add", "-A"]);
    await git(cwd, ["commit", "-qm", "rename and delete"]);
    const head = await git(cwd, ["rev-parse", "HEAD"]);
    const renamedBlob = await git(cwd, ["rev-parse", `${head}:renamed.ts`]);
    const renamedText = ["stable\n".repeat(99), "changed\n"].join("");
    const writes: unknown[] = [];
    const state = {
      upsertScanFinding(input: unknown) {
        writes.push(input);
        return row();
      },
      markScanFindingFixed(...args: unknown[]) {
        writes.push(args);
      },
    };
    const result = await resolveAndApplyScanFindings({
      repo: cwd,
      runId: "new",
      head,
      now: "now",
      complete: true,
      snapshot: {
        head,
        complete: true,
        paths: new Map([
          ["a.ts", { oid: aBlob, mode: "100644" }],
          ["renamed.ts", { oid: renamedBlob, mode: "100644" }],
        ]),
        blobs: new Map(),
      },
      findings: [
        row({ repo: cwd, last_seen_head: base, current_path: "a.ts", current_blob: aBlob }),
        row({
          id: "m",
          repo: cwd,
          fingerprint: "m",
          last_seen_head: base,
          current_path: "old.ts",
          current_blob: oldBlob,
        }),
        row({
          id: "f",
          repo: cwd,
          fingerprint: "f",
          last_seen_head: base,
          current_path: "gone.ts",
          current_blob: goneBlob,
        }),
      ],
      reader: {
        async readCurrent(path) {
          if (path === "a.ts") {
            return { status: "present" as const, oid: aBlob, text: "one\ntwo\n" };
          }
          if (path === "renamed.ts") {
            return { status: "present" as const, oid: renamedBlob, text: renamedText };
          }
          return { status: "missing" as const };
        },
        async readBlob(oid) {
          return {
            status: "present" as const,
            oid,
            text: oid === oldBlob ? "stable\n".repeat(100) : "gone\n",
          };
        },
        pathsForBlob: () => [],
      },
      mapper: async () => ({
        status: "changed",
        newPath: null,
        mapLine: (line) => ({ line, status: "moved" as const }),
      }),
    });
    expect(result.results.map((x) => x.status)).toEqual(["unchanged", "moved", "fixed"]);
    expect(result.fixed).toBe(1);
    expect(writes).toHaveLength(0);
    expect(result.fixed_fingerprints).toEqual(["f"]);
    expect(result.upserts[0]).toMatchObject({
      original_path: "old.ts",
      current_path: "renamed.ts",
      current_blob: renamedBlob,
      run_id: "new",
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("does not write unchanged or incomplete deletion", async () => {
  const writes: unknown[] = [];
  const state = {
    upsertScanFinding(input: unknown) {
      writes.push(input);
      return row();
    },
    markScanFindingFixed(...args: unknown[]) {
      writes.push(args);
    },
  };
  const snapshot = { head: oid("h"), complete: false, paths: new Map(), blobs: new Map() };
  const result = await resolveAndApplyScanFindings({
    repo: "repo",
    runId: "new",
    head: oid("h"),
    now: "now",
    complete: false,
    snapshot,
    findings: [row(), row({ id: "gone", current_path: "gone.ts" })],
    reader: {
      async readCurrent(path) {
        return path === "gone.ts"
          ? { status: "missing" }
          : { status: "present", oid: oid("a"), text: "one\ntwo\n" };
      },
      async readBlob() {
        return { status: "present", oid: oid("a"), text: "one\ntwo\n" };
      },
    },
    mapper: async () => ({
      status: "changed",
      newPath: null,
      mapLine: (line) => ({ line, status: "moved" as const }),
    }),
  });
  expect(result.upserts).toEqual([]);
  expect(result.fixed_fingerprints).toEqual([]);
});
