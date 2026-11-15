import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { lstatSync, realpathSync, rmSync } from "node:fs";
import * as os from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { CodexCredentialStore } from "../src/runner/codex-credentials.ts";
import { codexFixture } from "./helpers/codex-fixture.ts";
import { codexFixtureFilesystem } from "./helpers/codex-fixture-filesystem.ts";
import { testSandbox } from "./preload.ts";

test("Linux credential fixtures belong to the preload sandbox, never the OS account home", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  if (!platform) throw new Error("Missing platform descriptor");
  Object.defineProperty(process, "platform", { value: "linux" });
  const user = spyOn(os, "userInfo").mockImplementation(() => {
    throw new Error("must never discover OS account home");
  });
  let root: string | undefined;
  try {
    root = codexFixture("revu-codex-fixture-");
    const child = relative(realpathSync(testSandbox.sandbox), root);
    expect(child).not.toBe("");
    expect(child.startsWith("..")).toBe(false);
    expect(child.includes(sep)).toBe(false);
    expect(lstatSync(root).mode & 0o777).toBe(0o700);
    expect(user).not.toHaveBeenCalled();
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
    user.mockRestore();
    Object.defineProperty(process, "platform", platform);
  }
});

test("Linux fixture view is confined to sticky root-owned ancestors and restores refusal", () => {
  const home = codexFixture("revu-codex-view-");
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  if (!platform) throw new Error("Missing platform descriptor");
  const sandbox = realpathSync(testSandbox.sandbox);
  const parent = dirname(sandbox);
  // Drop a previously installed native Linux view before testing this view.
  codexFixtureFilesystem(sandbox)();
  const inspect = fs.lstatSync;
  // Model Linux /tmp metadata without changing permissions on any host path.
  const metadata = ((...args: Parameters<typeof fs.lstatSync>) => {
    const stat = inspect(...args);
    if (!stat || args[0] !== parent) return stat;
    return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { mode: 0o41777, uid: 0 });
  }) as typeof fs.lstatSync;
  let restore = () => {};
  Object.defineProperty(process, "platform", { value: "linux" });
  try {
    restore = codexFixtureFilesystem(sandbox, metadata);
    expect(fs.lstatSync(parent).mode & 0o1000).toBe(0o1000);
    expect(fs.lstatSync(parent).mode & 0o022).toBe(0);
    expect(fs.lstatSync(home).mode).toBe(inspect(home).mode);
    const store = new CodexCredentialStore({
      home,
      authFile: join(home, "private", "auth.json"),
      repositoryRoots: [],
      context: { kind: "owner-local" },
    });
    expect(store.prepare(true)).toBe(true);
    fs.chmodSync(home, 0o777);
    expect(() => store.prepare(false)).toThrow("writable");
    fs.chmodSync(home, 0o700);
    restore();
    restore = () => {};
    const unsafe = spyOn(fs, "lstatSync").mockImplementation(metadata);
    try {
      expect(() => store.prepare(false)).toThrow("writable");
    } finally {
      unsafe.mockRestore();
    }
  } finally {
    restore();
    Object.defineProperty(process, "platform", platform);
    rmSync(home, { recursive: true, force: true });
  }
});
