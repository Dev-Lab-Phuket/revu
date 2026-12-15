import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function withCase(run: (root: string, inventory: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "revu-golden-boundaries-"));
  try {
    const inventory = join(root, "case");
    await mkdir(inventory);
    await run(root, inventory);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function capture(inventory: string, args: string[]) {
  await writeFile(join(inventory, "case.json"), JSON.stringify({ args }));
  const child = Bun.spawn([process.execPath, "parity/capture/golden.ts", inventory], {
    stdout: "ignore",
    stderr: "pipe",
  });
  const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  return { status, stderr };
}

test("capture rejects escaping paths before invoking init", async () => {
  await withCase(async (root, inventory) => {
    const outside = join(root, "outside");
    await mkdir(outside);
    await chmod(outside, 0o755);
    const target = join(outside, "config.toml");
    for (const args of [
      ["init", "--config", target],
      [`--config=${target}`, "init"],
      ["--config", "../outside/config.toml", "init"],
    ]) {
      const result = await capture(inventory, args);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("Unsafe fixture argument");
      expect(await Bun.file(target).exists()).toBe(false);
      expect((await stat(outside)).mode & 0o777).toBe(0o755);
    }
  });
});

test("capture rejects symlinked expectation files and directories", async () => {
  await withCase(async (root, inventory) => {
    const outside = join(root, "outside");
    await mkdir(outside);
    const sentinel = join(outside, "stdout");
    await writeFile(sentinel, "unchanged");
    const expected = join(inventory, "expected");
    await symlink(outside, expected);
    let result = await capture(inventory, ["--help"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Unsupported fixture directory");
    expect(await readFile(sentinel, "utf8")).toBe("unchanged");

    await rm(expected);
    await mkdir(expected);
    await symlink(sentinel, join(expected, "stdout"));
    result = await capture(inventory, ["--help"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Unsupported fixture entry");
    expect(await readFile(sentinel, "utf8")).toBe("unchanged");

    await rm(join(expected, "stdout"));
    expect((await capture(inventory, ["--help"])).status).toBe(0);
    expect(await readFile(join(expected, "stdout"), "utf8")).toContain("Usage: revu");
    expect(await readFile(join(expected, "status"), "utf8")).toBe("0\n");
  });
});
