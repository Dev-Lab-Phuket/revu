import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dashboardRepoPaths } from "../src/cli/index.ts";
import { safeRepoKey } from "../src/cli/local.ts";
import { legacyReviewDirectories } from "../src/cli/local-repo.ts";
import { ConfigSchema } from "../src/config.ts";

test("legacy directory recovery excludes nested checkouts, gitlinks, escapes and undiscoverable paths", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-local-identity-"));
  const repo = join(dir, "repo");
  const outside = join(dir, "outside");
  const git = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd });
    expect(result.exitCode).toBe(0);
    return new TextDecoder().decode(result.stdout).trim();
  };
  try {
    await mkdir(repo);
    await mkdir(outside);
    git(repo, "init");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "user.name", "Test");
    for (const name of ["good", "nested", "escape", "ancestor/child"]) {
      await mkdir(join(repo, name), { recursive: true });
      await writeFile(join(repo, name, "a.ts"), "reviewed");
    }
    git(repo, "add", ".");
    git(repo, "commit", "-m", "tracked directories");
    const head = git(repo, "rev-parse", "HEAD");
    git(repo, "update-index", "--add", "--cacheinfo", `160000,${head},gitlink`);
    git(repo, "commit", "-m", "gitlink");
    await mkdir(join(repo, "gitlink"));
    await mkdir(join(repo, "untracked"));
    git(join(repo, "nested"), "init");
    git(join(repo, "nested"), "remote", "add", "origin", "git@gitlab.com:foreign/repo.git");
    await rm(join(repo, "escape"), { recursive: true });
    await symlink(outside, join(repo, "escape"));
    await rm(join(repo, "ancestor"), { recursive: true });
    await mkdir(join(outside, "child"));
    await symlink(outside, join(repo, "ancestor"));
    const root = await realpath(repo);
    const paths = await dashboardRepoPaths(ConfigSchema.parse({}), root);
    expect(paths[await safeRepoKey(join(root, "good"))]).toBe(root);
    for (const name of ["nested", "gitlink", "escape", "ancestor", "ancestor/child", "untracked"]) {
      expect(paths[await safeRepoKey(join(root, name))]).toBeUndefined();
    }
    expect(paths[await safeRepoKey(outside)]).toBeUndefined();
    // Explicit configured path mappings remain untouched by legacy aliases.
    const configured = await dashboardRepoPaths(
      ConfigSchema.parse({ repos: [{ path: join(root, "good") }] }),
      root,
    );
    expect(configured[join(root, "good")]).toBe(join(root, "good"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("legacy directory recovery stops at 64 tracked candidates", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-local-identity-cap-"));
  const git = (...args: string[]) => expect(Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode).toBe(0);
  try {
    git("init");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    for (let i = 0; i < 70; i++) {
      const name = `d${String(i).padStart(3, "0")}`;
      await mkdir(join(repo, name));
      await writeFile(join(repo, name, "a"), "tracked");
    }
    git("add", ".");
    git("commit", "-m", "many directories");
    const root = await realpath(repo);
    const recovered = await legacyReviewDirectories(root);
    expect(recovered.length).toBeLessThanOrEqual(64);
    expect(recovered).toContain(join(root, "d000"));
    expect(recovered).not.toContain(join(root, "d064"));
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
