import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

test("compiled excerpt retains native syntax foreground and full-row finding background", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-standalone-excerpt-"));
  try {
    const home = join(dir, "home");
    const temporary = join(dir, "tmp");
    await mkdir(home);
    await mkdir(temporary);
    const binary = join(dir, "excerpt");
    const fixture = fileURLToPath(new URL("./fixtures/standalone-excerpt.ts", import.meta.url));
    const env = {
      HOME: home,
      XDG_CONFIG_HOME: home,
      XDG_CACHE_HOME: join(home, "cache"),
      TMPDIR: temporary,
      REVU_STATE_PATH: join(home, "unused.db"),
      PATH: "",
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
    };
    const build = Bun.spawn([process.execPath, "build", "--compile", fixture, "--outfile", binary], {
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30000,
    });
    const [buildOut, buildError, buildCode] = await Promise.all([
      new Response(build.stdout).text(),
      new Response(build.stderr).text(),
      build.exited,
    ]);
    expect({ code: buildCode, error: buildError }).toEqual({ code: 0, error: expect.any(String) });
    expect(buildOut + buildError).not.toContain("error:");
    const child = Bun.spawn([binary], { cwd: dir, env, stdout: "pipe", stderr: "pipe", timeout: 15000 });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    const result = JSON.parse(stdout);
    expect(result.compiled).toBe(true);
    expect(result.results.map((row: { variant: string }) => row.variant)).toEqual(["light", "dark"]);
    for (const row of result.results) {
      expect(row.parserInitialized).toBe(true);
      expect(row.keyword).not.toEqual(row.number);
      expect(row.background).toHaveLength(4);
    }
    console.info(`standalone excerpt: ${stdout.trim()}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 60000);
