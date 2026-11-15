import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareScanTreeSnapshot, scanBlobReader, scanTreeSnapshot } from "../src/scan/git-reader.ts";

test("reads deterministic exact-HEAD ordinary blobs, not dirty checkout", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-scan-reader-"));
  try {
    await run(repo, ["init", "-b", "main"]);
    await run(repo, ["config", "user.email", "a@b.test"]);
    await run(repo, ["config", "user.name", "a"]);
    await writeFile(join(repo, "z.ts"), "head");
    await writeFile(join(repo, "a.ts"), "same");
    await writeFile(join(repo, "b.ts"), "same");
    await mkdir(join(repo, "nested"));
    await writeFile(join(repo, "nested", "c.ts"), "nested");
    await run(repo, ["add", "."]);
    await run(repo, ["commit", "-m", "head"]);
    const head = await run(repo, ["rev-parse", "HEAD"]);
    await writeFile(join(repo, "z.ts"), "dirty");
    const one = await prepareScanTreeSnapshot(repo, head);
    const two = await prepareScanTreeSnapshot(repo, head);
    const reader = scanBlobReader(repo, one);
    expect([...one.paths.keys()]).toEqual(["a.ts", "b.ts", "nested/c.ts", "z.ts"]);
    expect([...one.paths]).toEqual([...two.paths]);
    expect(await reader.readCurrent("z.ts")).toMatchObject({ status: "present", text: "head" });
    const entry = one.paths.get("a.ts");
    expect(entry).toBeDefined();
    if (!entry) throw new Error("missing a.ts tree entry");
    expect(entry.oid).toBeDefined();
    expect(reader.pathsForBlob?.(entry.oid)).toEqual(["a.ts", "b.ts"]);
    expect(await reader.readBlob("bad")).toEqual({ status: "unavailable" });
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("maps bounded tree output to the scan tree size error", () => {
  expect(() => scanTreeSnapshot("a".repeat(40), null)).toThrow("scan tree too large");
});

test("keeps generic exact-HEAD reads bounded to 2 MiB", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-scan-reader-"));
  try {
    await run(repo, ["init", "-b", "main"]);
    await run(repo, ["config", "user.email", "a@b.test"]);
    await run(repo, ["config", "user.name", "a"]);
    await writeFile(join(repo, "large.txt"), "x".repeat(2 * 1024 * 1024 + 1));
    await run(repo, ["add", "."]);
    await run(repo, ["commit", "-m", "head"]);
    const head = await run(repo, ["rev-parse", "HEAD"]);
    const reader = scanBlobReader(repo, await prepareScanTreeSnapshot(repo, head));
    expect(await reader.readCurrent("large.txt")).toEqual({ status: "unavailable" });
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

async function run(cwd: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if ((await proc.exited) !== 0) throw new Error(await new Response(proc.stderr).text());
  return (await new Response(proc.stdout).text()).trim();
}
