import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defaultStatePath } from "../src/state/db.ts";
import { assertOwnedTestPath, startIsolatedTestChild, testChildEnv } from "./helpers/isolation.ts";
import { testSandbox } from "./preload.ts";

const preload = resolve("test/preload.ts");
const fixture = resolve("test/fixtures/state-isolation-child.ts");

test("preload redirects default state and child environment to its sandbox", () => {
  expect(process.env.HOME).toBe(testSandbox.sandbox);
  expect(process.env.XDG_CONFIG_HOME).toBe(testSandbox.sandbox);
  expect(process.env.REVU_STATE_PATH).toBe(testSandbox.statePath);
  expect(process.env.TMPDIR).toBe(testSandbox.sandbox);
  expect(tmpdir()).toBe(testSandbox.sandbox);
  expect(defaultStatePath()).toBe(testSandbox.statePath);
  expect(() => assertOwnedTestPath(testSandbox.sandbox, defaultStatePath())).not.toThrow();
  const env = testChildEnv({
    HOME: join(testSandbox.sandbox, "fixture-home"),
    REVU_STATE_PATH: "relative.db",
  });
  expect(env.HOME).toBe(join(testSandbox.sandbox, "fixture-home"));
  expect(env.REVU_STATE_PATH).toBe("relative.db");
  expect(env.XDG_CONFIG_HOME).toBe(testSandbox.sandbox);
  expect(env.TMPDIR).toBe(testSandbox.sandbox);
});

for (const key of ["HOME", "XDG_CONFIG_HOME", "REVU_STATE_PATH", "TMPDIR"]) {
  test(`preload rejects attributable ${key} escape`, () => {
    const child = spawnSync(process.execPath, ["test", "--preload", preload, fixture], {
      cwd: testSandbox.sandbox,
      env: testChildEnv({ ISOLATION_ESCAPE: key }),
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(child.error).toBeUndefined();
    expect(child.status).not.toBe(0);
    const output = String(child.stdout) + String(child.stderr);
    expect(output).toContain("state-isolation guard failed");
    expect(output).toContain(key);
  });
}

test("preloaded child keeps sandbox defaults without an escape", () => {
  const child = spawnSync(process.execPath, ["test", "--preload", preload, fixture], {
    cwd: testSandbox.sandbox,
    env: testChildEnv(),
    encoding: "utf8",
    timeout: 10_000,
  });
  expect(child.error).toBeUndefined();
  expect(child.status).toBe(0);
});

for (const suffix of ["", "-wal", "-shm"]) {
  test(`owned child rejects synthetic production state.db${suffix} access before writing`, () => {
    const dir = mkdtempSync(join(tmpdir(), "revu-state-guard-"));
    try {
      const fakeHome = join(dir, "production-home");
      const artifacts = join(fakeHome, ".local", "state", "revu");
      mkdirSync(artifacts, { recursive: true });
      const target = join(artifacts, `state.db${suffix}`);
      writeFileSync(target, "production sentinel");
      const child = spawnSync(process.execPath, ["test", "--preload", preload, fixture], {
        cwd: dir,
        encoding: "utf8",
        timeout: 10_000,
        env: testChildEnv({ HOME: fakeHome, ISOLATION_TARGET: target }),
      });
      expect(child.error).toBeUndefined();
      expect(child.status).not.toBe(0);
      expect(String(child.stdout) + String(child.stderr)).toContain("test resource escaped owned sandbox");
      expect(readFileSync(target, "utf8")).toBe("production sentinel");
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });
}

test("resource boundary rejects symlink escape without banning owned explicit DB paths", () => {
  const dir = mkdtempSync(join(tmpdir(), "resource-boundary-"));
  try {
    const owned = join(dir, "owned");
    const foreign = join(dir, "foreign");
    mkdirSync(owned);
    mkdirSync(foreign);
    symlinkSync(foreign, join(owned, "link"));
    expect(() => assertOwnedTestPath(owned, join(owned, "explicit.db"))).not.toThrow();
    expect(() => assertOwnedTestPath(owned, join(owned, "link", "state.db-wal"))).toThrow(
      "escaped owned sandbox",
    );
    expect(() => {
      testChildEnv({ REVU_STATE_PATH: resolve(testSandbox.sandbox, "..", "foreign.db") });
    }).toThrow("escaped owned sandbox");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const descendant of [false, true]) {
  test(`resource boundary rejects dangling symlink ${descendant ? "descendant" : "direct path"}`, () => {
    const dir = mkdtempSync(join(tmpdir(), "dangling-boundary-"));
    try {
      const owned = join(dir, "owned");
      const foreign = join(dir, "foreign");
      mkdirSync(owned);
      mkdirSync(foreign);
      const missing = join(foreign, "missing");
      const link = join(owned, "dangling");
      symlinkSync(missing, link);
      expect(existsSync(missing)).toBe(false);
      expect(() => assertOwnedTestPath(owned, join(owned, "missing", "state.db"))).not.toThrow();
      const target = descendant ? join(link, "state.db") : link;
      expect(() => assertOwnedTestPath(owned, target)).toThrow("dangling symlink");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("unrelated simulated production writer is tolerated while a preloaded child runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ambient-writer-"));
  const ready = join(dir, "ready");
  const release = join(dir, "release");
  const scratch = join(dir, "ambient.test.ts");
  writeFileSync(
    scratch,
    `import { test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
test("wait for unrelated writer", async () => {
  writeFileSync(${JSON.stringify(ready)}, "ready");
  while (!existsSync(${JSON.stringify(release)})) await Bun.sleep(5);
});
`,
  );
  const child = Bun.spawn([process.execPath, "test", "--preload", preload, scratch], {
    cwd: dir,
    env: testChildEnv({ HOME: dir, TMPDIR: dir }),
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    await waitFor(() => existsSync(ready));
    // These are fake production resources outside the nested preload sandbox.
    const state = join(dir, ".local", "state", "revu");
    mkdirSync(state, { recursive: true });
    for (const suffix of ["", "-wal", "-shm"])
      writeFileSync(join(state, `state.db${suffix}`), "unrelated writer");
    writeFileSync(join(dir, "revu-unrelated-temp"), "unrelated writer");
    writeFileSync(release, "continue");
    const [code, output] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(output).not.toContain("state-isolation guard failed");
    expect(code).toBe(0);
    expect(readFileSync(join(state, "state.db-wal"), "utf8")).toBe("unrelated writer");
    expect(existsSync(join(dir, "revu-unrelated-temp"))).toBe(true);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child.exited;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent independent children keep hermetic sandboxes and abort only their owner", async () => {
  const script = `const fs = require("node:fs");
const path = require("node:path");
const root = process.env.HOME;
if (process.env.XDG_CONFIG_HOME !== root || process.env.TMPDIR !== root || process.env.REVU_STATE_PATH !== path.join(root, "state.db")) process.exit(2);
fs.writeFileSync(process.env.REVU_STATE_PATH, "owned");
fs.writeFileSync("ready", "ready");
const timer = setInterval(() => {
  if (fs.existsSync("finish")) { clearInterval(timer); process.exit(0); }
}, 5);`;
  const first = startIsolatedTestChild([process.execPath, "-e", script]);
  const second = startIsolatedTestChild([process.execPath, "-e", script]);
  try {
    await waitFor(() => existsSync(join(first.root, "ready")) && existsSync(join(second.root, "ready")));
    expect(first.root).not.toBe(second.root);
    await first.dispose();
    expect(existsSync(first.root)).toBe(false);
    expect(second.proc.exitCode).toBeNull();
    expect(readFileSync(join(second.root, "state.db"), "utf8")).toBe("owned");
    writeFileSync(join(second.root, "finish"), "finish");
    expect(await second.proc.exited).toBe(0);
  } finally {
    await first.dispose();
    await second.dispose();
  }
  expect(existsSync(second.root)).toBe(false);
});

async function waitFor(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!ready()) {
    if (Date.now() >= deadline) throw new Error("isolation child readiness timed out");
    await Bun.sleep(5);
  }
}
