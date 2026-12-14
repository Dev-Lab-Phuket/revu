import { expect, test } from "bun:test";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { installLaunchd, launchdCommand, launchdPlist } from "../src/cli/launchd.ts";

test("launchd resolves script symlinks, preserves runtime symlinks and argv, and escapes XML", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-launchd-entry-"));
  try {
    const script = join(dir, "entry & space.ts");
    const link = join(dir, "revu");
    const runtime = join(dir, "runtime");
    await writeFile(script, "");
    await symlink(script, link);
    await symlink(process.execPath, runtime);
    const command = await launchdCommand({ execPath: runtime, main: link });
    expect(command).toEqual({
      revuPath: runtime,
      revuArgs: [await realpath(script)],
    });
    const plistPath = join(dir, "poll.plist");
    await installLaunchd(
      { ...command, plistPath, logDir: dir, configPath: "/config space/<&>\"'.toml" },
      async () => {},
    );
    const plist = await readFile(plistPath, "utf8");
    expect(plist).toContain("entry &amp; space.ts</string>");
    expect(plist).toContain("<string>--config</string>");
    expect(plist).toContain("/config space/&lt;&amp;&gt;&quot;&apos;.toml");
    expect(plist.indexOf("entry &amp; space.ts</string>")).toBeLessThan(
      plist.indexOf("<string>poll</string>"),
    );
    for (const main of ["/$bunfs/root/revu", "B:/~BUN/root/revu"]) {
      const compiled = await launchdCommand({ execPath: runtime, main });
      expect(compiled).toEqual({ revuPath: runtime });
      expect(launchdPlist(compiled)).not.toContain("bunfs");
    }
    await expect(launchdCommand({ execPath: runtime, main: join(dir, "missing") })).rejects.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
function plistExecutable(plist: string): string {
  const executable = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1];
  if (!executable) throw new Error("missing plist executable");
  return executable;
}

test("poll install CLI prefers a later source runtime alias without host launchctl", async () => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "revu-launchd-cli-"));
  try {
    const fake = join(dir, "launchctl");
    await writeFile(fake, "#!/bin/sh\nexit 0\n");
    await chmod(fake, 0o755);
    const oldVersion = join(dir, "version-old");
    const newVersion = join(dir, "version-new");
    const current = join(dir, "current");
    const aliases = join(dir, "aliases");
    const other = join(dir, "other");
    await mkdir(oldVersion);
    await mkdir(other);
    await copyFile(process.execPath, join(oldVersion, "bun"));
    await symlink(fake, join(other, "bun"));
    await symlink(oldVersion, current);
    await symlink(dir, aliases);
    const env = {
      ...process.env,
      HOME: dir,
      PATH: `${join(aliases, "version-old")}:${other}:${join(aliases, "current")}:${dir}`,
    };
    const config = join(dir, "config & space.toml");
    await writeFile(config, "repos = []");
    const entry = fileURLToPath(new URL("../src/cli/index.ts", import.meta.url));
    const child = Bun.spawn(["bun", entry, "--config", config, "poll", "--install"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const stderr = await new Response(child.stderr).text();
    expect(await child.exited).toBe(0);
    expect(stderr).toBe("");
    const plist = await readFile(join(dir, "Library/LaunchAgents/com.revu.poll.plist"), "utf8");
    const runtime = plistExecutable(plist);
    expect(runtime).toBe(join(aliases, "current", "bun"));
    expect(plist).toContain(`<string>${runtime}</string><string>${await realpath(entry)}</string>`);
    expect(plist).toContain(`<key>PATH</key><string>${env.PATH}</string>`);
    expect(plist).toContain("config &amp; space.toml</string>");
    await rename(oldVersion, newVersion);
    await rm(current);
    await symlink(newVersion, current);
    const once = Bun.spawn([runtime, entry, "poll", "--once", "--config", config], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await once.exited).toBe(0);
    expect(await new Response(once.stderr).text()).toBe("");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("compiled Bun entrypoint is not an external script argument", async () => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "revu-launchd-compiled-"));
  try {
    const fixture = join(dir, "entry.ts");
    const versionDir = join(dir, "version-old");
    const nextDir = join(dir, "version-new");
    const current = join(dir, "current");
    await mkdir(versionDir);
    await symlink(versionDir, current);
    const binary = join(versionDir, "compiled revu");
    const stableBinary = join(current, "compiled revu");
    const modulePath = fileURLToPath(new URL("../src/cli/launchd.ts", import.meta.url));
    await writeFile(
      fixture,
      `import { launchdCommand } from ${JSON.stringify(modulePath)}; console.log(JSON.stringify({ main: Bun.main, argv: process.argv, command: await launchdCommand() }));`,
    );
    const build = Bun.spawn([process.execPath, "build", "--compile", fixture, "--outfile", binary], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const error = await new Response(build.stderr).text();
    expect(await build.exited).toBe(0);
    expect(error).not.toContain("error:");
    const env = { ...process.env, PATH: `${versionDir}:${current}` };
    const proc = Bun.spawn([binary, "poll", "--once"], { env, stdout: "pipe", stderr: "pipe" });
    const result = JSON.parse(await new Response(proc.stdout).text());
    expect(await proc.exited).toBe(0);
    expect(result.command).toEqual({ revuPath: stableBinary });
    const plist = launchdPlist(result.command);
    expect(plist).toContain(`<string>${stableBinary}</string>`);
    expect(plist).not.toContain(versionDir);
    await rename(versionDir, nextDir);
    await rm(current);
    await symlink(nextDir, current);
    const upgraded = Bun.spawnSync([plistExecutable(plist), "poll", "--once"], { env });
    expect(upgraded.exitCode).toBe(0);
    expect(result.argv.slice(2)).toEqual(["poll", "--once"]);
    expect(result.main).toContain("/$bunfs/");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);

test("launch and compile tests work from a module directory containing spaces", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-module space-"));
  try {
    const tests = join(dir, "test");
    await mkdir(tests);
    const copied = join(tests, "launchd-entrypoint.test.ts");
    await copyFile(fileURLToPath(import.meta.url), copied);
    await symlink(fileURLToPath(new URL("../src", import.meta.url)), join(dir, "src"), "dir");
    const child = Bun.spawn(
      [
        process.execPath,
        "run",
        "test",
        copied,
        "--test-name-pattern",
        "^(poll install CLI|compiled Bun entrypoint)",
      ],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        env: { ...process.env },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ code, output: stdout + stderr }).toEqual({ code: 0, output: expect.stringContaining("2 pass") });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
