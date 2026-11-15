#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const git = (...args) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
try {
  const configured = git("config", "--get", "core.hooksPath");
  if (configured.status !== 1) {
    throw new Error(
      "core.hooksPath is configured or unreadable; integrate scripts/pre-commit into your existing hook facility manually. No hooks changed.",
    );
  }
  const common = git("rev-parse", "--git-common-dir");
  if (common.status !== 0)
    throw new Error("Cannot resolve the Git common directory. Run from a Git checkout.");
  const hooks = resolve(root, common.stdout.trim(), "hooks");
  const target = resolve(hooks, "pre-commit");
  const source = readFileSync(resolve(root, "scripts/pre-commit"));
  mkdirSync(hooks, { recursive: true });
  // Never replace an unknown hook, including a dangling symlink or directory.
  if (
    existsSync(target) ||
    (() => {
      try {
        lstatSync(target);
        return true;
      } catch (error) {
        if (error.code === "ENOENT") return false;
        throw error;
      }
    })()
  ) {
    const stat = lstatSync(target);
    if (!stat.isFile() || stat.isSymbolicLink() || !readFileSync(target).equals(source)) {
      throw new Error(
        `Existing pre-commit hook at ${target}; integrate scripts/pre-commit manually. No hooks changed.`,
      );
    }
    chmodSync(target, 0o755);
    console.log(`Lint hook already installed: ${target}`);
  } else {
    // Exclusive creation also refuses a concurrent installation; no clobber.
    const fd = openSync(target, "wx", 0o755);
    try {
      writeFileSync(fd, source);
    } finally {
      closeSync(fd);
    }
    chmodSync(target, 0o755);
    console.log(`Installed lint hook: ${target}`);
  }
  console.log("Shared by linked worktrees; all other hooks and core.hooksPath are unchanged.");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
