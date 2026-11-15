import { expect, test } from "bun:test";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseScanPathFates, scanPathFates } from "../src/scan/renames.ts";
import type { ScanFindingRow } from "../src/state/db.ts";

const oid = (char: string) => char.repeat(40);

function finding(path: string, anchor: string): ScanFindingRow {
  return {
    id: path,
    repo: "repo",
    fingerprint: path,
    first_run_id: "run",
    last_run_id: "run",
    first_seen_head: anchor,
    last_seen_head: anchor,
    original_path: path,
    original_blob: oid("a"),
    original_line: 1,
    original_end_line: null,
    current_path: path,
    current_blob: oid("a"),
    current_line: 1,
    current_end_line: null,
    rule_id: null,
    source: "correctness",
    kind: "bug",
    severity: "high",
    title: "title",
    body: "body",
    suggestion: null,
    confidence: 1,
    verdict: "real",
    owner: null,
    owner_source: "none",
    status: "open",
    created_at: "now",
    updated_at: "now",
    fixed_at: null,
    issue_number: null,
    issue_url: null,
    issue_state: null,
  } as ScanFindingRow;
}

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
async function repo(path = "old file.ts") {
  const cwd = await mkdtemp(join(tmpdir(), "revu-scan-renames-"));
  await git(cwd, ["init", "-q"]);
  await git(cwd, ["config", "user.email", "test@example.com"]);
  await git(cwd, ["config", "user.name", "Test"]);
  await writeFile(join(cwd, path), "stable\n".repeat(100));
  await git(cwd, ["add", "."]);
  await git(cwd, ["commit", "-qm", "initial"]);
  return {
    cwd,
    path,
    head: await git(cwd, ["rev-parse", "HEAD"]),
    cleanup: () => rm(cwd, { recursive: true, force: true }),
  };
}

test("collects rename+edit and deletion fates from full-tree diffs", async () => {
  const fixture = await repo();
  try {
    await rename(join(fixture.cwd, fixture.path), join(fixture.cwd, "new file.ts"));
    await writeFile(join(fixture.cwd, "new file.ts"), ["stable\n".repeat(99), "changed\n"].join(""));
    await git(fixture.cwd, ["add", "-A"]);
    await git(fixture.cwd, ["commit", "-qm", "rename"]);
    const head = await git(fixture.cwd, ["rev-parse", "HEAD"]);
    const renamed = await scanPathFates({
      repo: fixture.cwd,
      head,
      findings: [finding(fixture.path, fixture.head)],
      paths: new Map([["new file.ts", {}]]),
    });
    expect(renamed.get(fixture.path)).toEqual({ status: "renamed", path: "new file.ts" });

    await rm(join(fixture.cwd, "new file.ts"));
    await git(fixture.cwd, ["add", "-A"]);
    await git(fixture.cwd, ["commit", "-qm", "delete"]);
    const deleted = await scanPathFates({
      repo: fixture.cwd,
      head: await git(fixture.cwd, ["rev-parse", "HEAD"]),
      findings: [finding("new file.ts", head)],
      paths: new Map(),
    });
    expect(deleted.get("new file.ts")).toEqual({ status: "deleted" });
  } finally {
    await fixture.cleanup();
  }
});

test("caps rename anchors by finding count", async () => {
  const fixture = await repo();
  try {
    const anchors: string[] = [];
    for (let index = 0; index < 9; index++) {
      await writeFile(join(fixture.cwd, `file-${index}.ts`), "stable\n");
      await git(fixture.cwd, ["add", "."]);
      await git(fixture.cwd, ["commit", "-qm", `add ${index}`]);
      anchors.push(await git(fixture.cwd, ["rev-parse", "HEAD"]));
    }
    await Promise.all(anchors.map((_, index) => rm(join(fixture.cwd, `file-${index}.ts`))));
    await git(fixture.cwd, ["add", "-A"]);
    await git(fixture.cwd, ["commit", "-qm", "delete"]);
    const heavy = [...anchors].sort().at(-1) as string;
    const heavyIndex = anchors.indexOf(heavy);
    const excluded = anchors
      .filter((anchor) => anchor !== heavy)
      .sort()
      .at(-1) as string;
    const excludedIndex = anchors.indexOf(excluded);
    const rows = anchors.map((anchor, index) => finding(`file-${index}.ts`, anchor));
    rows.push({ ...finding(`file-${heavyIndex}.ts`, heavy), fingerprint: "heavy-2" });
    const fates = await scanPathFates({
      repo: fixture.cwd,
      head: await git(fixture.cwd, ["rev-parse", "HEAD"]),
      findings: rows,
      paths: new Map(),
    });
    expect(fates.get(`file-${heavyIndex}.ts`)).toEqual({ status: "deleted" });
    expect(fates.get("heavy-2")).toEqual({ status: "deleted" });
    expect(fates.get(`file-${excludedIndex}.ts`)).toEqual({ status: "unknown" });
  } finally {
    await fixture.cleanup();
  }
});

test("fails closed for unverifiable anchors, special paths, malformed records, and bounds", async () => {
  const fixture = await repo("sp ace-å.ts");
  try {
    await rename(join(fixture.cwd, fixture.path), join(fixture.cwd, "new sp ace-å.ts"));
    await git(fixture.cwd, ["add", "-A"]);
    await git(fixture.cwd, ["commit", "-qm", "rename"]);
    const fates = await scanPathFates({
      repo: fixture.cwd,
      head: await git(fixture.cwd, ["rev-parse", "HEAD"]),
      findings: [finding(fixture.path, fixture.head), finding("missing.ts", oid("f"))],
      paths: new Map([["new sp ace-å.ts", {}]]),
    });
    expect(fates.get(fixture.path)).toEqual({ status: "renamed", path: "new sp ace-å.ts" });
    expect(fates.get("missing.ts")).toEqual({ status: "unknown" });
    expect(parseScanPathFates("R100\0a\0b\0R100\0a\0c\0")).toBeUndefined();
    expect(parseScanPathFates("D\0a\0")).toEqual(new Map([["a", { status: "deleted" }]]));
    expect(parseScanPathFates("M\0a\0")).toEqual(new Map());
    expect(parseScanPathFates("M\0a")).toBeUndefined();
    expect(parseScanPathFates("R\0a\0")).toBeUndefined();
    expect(parseScanPathFates("C\0a\0")).toBeUndefined();
    expect(
      parseScanPathFates(
        Array.from({ length: 5_001 }, (_, i) => ["D\0p", String(i), "\0"].join("")).join(""),
      ),
    ).toBeUndefined();
  } finally {
    await fixture.cleanup();
  }
});
