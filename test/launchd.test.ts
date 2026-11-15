import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LAUNCHD_LABEL, installLaunchd, launchdPlist, removeLaunchd } from "../src/cli/launchd.ts";

test("launchd plist uses absolute program, foreground poll once, logs, interval, and escaping", () => {
  const plist = launchdPlist({ revuPath: "/tmp/revu&bin", logDir: "/tmp/revu<logs>" });
  expect(plist).toContain(`<key>Label</key><string>${LAUNCHD_LABEL}</string>`);
  expect(plist).toContain("<string>/tmp/revu&amp;bin</string>");
  expect(plist).toContain("<string>poll</string>");
  expect(plist).toContain("<string>--once</string>");
  expect(plist).toContain("<key>StartInterval</key><integer>600</integer>");
  expect(plist).toContain("/tmp/revu&lt;logs&gt;/poll.out.log");
  expect(launchdPlist({ revuPath: "/tmp/revu", path: "/x:/y" })).toContain(
    "<key>PATH</key><string>/x:/y</string>",
  );
  expect(launchdPlist({ revuPath: "/tmp/revu" })).not.toContain("<string>--config</string>");
  expect(launchdPlist({ revuPath: "/tmp/revu", configPath: "/tmp/revu/config.toml" })).toContain(
    "<string>--config</string>\n    <string>/tmp/revu/config.toml</string>",
  );
  expect(() => launchdPlist({ revuPath: "revu" })).toThrow(/absolute/);
});

test("install writes plist atomically and calls injected launchctl only", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-launchd-"));
  const plistPath = join(dir, "a", "revu.plist");
  const calls: string[][] = [];
  try {
    await installLaunchd(
      { revuPath: "/usr/local/bin/revu", plistPath, logDir: join(dir, "logs") },
      async (args) => {
        calls.push(args);
      },
    );
    expect(await readFile(plistPath, "utf8")).toContain("/usr/local/bin/revu");
    expect(calls.map((c) => c[0])).toEqual(["bootout", "bootstrap", "kickstart"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("remove is idempotent and swallows launchctl bootout errors", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-launchd-"));
  const plistPath = join(dir, "missing.plist");
  let called = false;
  try {
    await removeLaunchd(plistPath, async () => {
      called = true;
      throw new Error("gone");
    });
    expect(called).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
