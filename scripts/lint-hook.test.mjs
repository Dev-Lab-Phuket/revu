import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scripts = dirname(fileURLToPath(import.meta.url));
const run = (cwd, command, args, env = {}) =>
  spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
const git = (cwd, ...args) => {
  const result = run(cwd, "git", args);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};

test("installer preserves hooks, refuses unknown hooks, and shares linked-worktree installation", () => {
  const temp = mkdtempSync(join(tmpdir(), "lint-hook-"));
  const repo = join(temp, "repo with spaces");
  const linked = join(temp, "linked worktree");
  try {
    mkdirSync(join(repo, "scripts"), { recursive: true });
    for (const file of ["pre-commit", "install-lint-hook.mjs"])
      copyFileSync(join(scripts, file), join(repo, "scripts", file));
    git(repo, "init", "--initial-branch=fixture");
    git(
      repo,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "fixture",
    );
    const hooks = join(repo, ".git", "hooks");
    const target = join(hooks, "pre-commit");
    const post = join(hooks, "post-checkout");
    writeFileSync(post, "preserve this hook");
    writeFileSync(target, "unknown hook");
    const install = (path = repo) =>
      run(temp, process.execPath, [join(path, "scripts", "install-lint-hook.mjs")]);
    assert.equal(install().status, 1);
    assert.equal(readFileSync(target, "utf8"), "unknown hook");
    rmSync(target);
    symlinkSync(join(temp, "missing"), target);
    assert.equal(install().status, 1);
    rmSync(target);
    git(repo, "config", "core.hooksPath", "other-hooks");
    assert.equal(install().status, 1);
    git(repo, "config", "--unset", "core.hooksPath");
    assert.equal(install().status, 0);
    assert.equal(install().status, 0);
    assert.equal(readFileSync(post, "utf8"), "preserve this hook");
    assert.equal(readFileSync(target, "utf8"), readFileSync(join(scripts, "pre-commit"), "utf8"));
    git(repo, "worktree", "add", "-b", "linked", linked);
    mkdirSync(join(linked, "scripts"));
    for (const file of ["pre-commit", "install-lint-hook.mjs"])
      copyFileSync(join(scripts, file), join(linked, "scripts", file));
    assert.equal(install(linked).status, 0);
    // Exercise the copied shared hook in each committing worktree, using fake Bun.
    const bin = join(temp, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "bun"),
      [
        "#!/bin/sh",
        '[ "$1" = run ] && [ "$2" = lint ] || exit 99',
        'printf "%s" "$PWD"',
        'exit "${LINT_STATUS:-0}"',
        "",
      ].join("\n"),
    );
    chmodSync(join(bin, "bun"), 0o755);
    for (const worktree of [repo, linked]) {
      const success = run(worktree, "sh", [target], { PATH: `${bin}:${process.env.PATH}` });
      assert.equal(success.status, 0, success.stderr);
      assert.equal(success.stdout, realpathSync(worktree));
      assert.equal(
        run(worktree, "sh", [target], { PATH: `${bin}:${process.env.PATH}`, LINT_STATUS: "7" }).status,
        7,
      );
    }
    assert.equal(run(repo, "git", ["config", "--get", "core.hooksPath"]).status, 1);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
