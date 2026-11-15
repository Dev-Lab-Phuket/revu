import { expect, test } from "bun:test";
import { sanitizedChildEnv, sanitizedGitEnv } from "../src/child-env.ts";

test("sanitized child environment removes Context7 only", () => {
  expect(
    sanitizedChildEnv({
      CONTEXT7_API_KEY: "sentinel",
      PATH: "/bin",
      GH_CONFIG_DIR: "/tmp/gh",
      GH_TOKEN: "token",
      CUSTOM: "kept",
    }),
  ).toEqual({ PATH: "/bin", GH_CONFIG_DIR: "/tmp/gh", GH_TOKEN: "token", CUSTOM: "kept" });
});

test("sanitized Git environment keeps unrelated values", () => {
  expect(
    sanitizedGitEnv({
      CUSTOM: "kept",
      GIT_DIR: "/attacker/repo",
      GIT_WORK_TREE: "/attacker/tree",
      GIT_INDEX_FILE: "/attacker/index",
      GIT_OBJECT_DIRECTORY: "/attacker/objects",
      GIT_ALTERNATE_OBJECT_DIRECTORIES: "/attacker/alternate",
      GIT_EXTERNAL_DIFF: "/attacker/diff",
      GIT_DIFF_OPTS: "--ext-diff",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.worktree",
      GIT_CONFIG_VALUE_0: "/attacker/tree",
      GIT_CONFIG_GLOBAL: "/attacker/config",
      GIT_CONFIG_SYSTEM: "/attacker/system",
    }),
  ).toEqual({ CUSTOM: "kept" });
});
