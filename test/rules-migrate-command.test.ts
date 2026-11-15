import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  __rulesMigrateTestHooks,
  applyRulesMigration,
  confirmRulesMigration,
  finalizeRulesMigration,
  planRulesMigration,
} from "../src/cli/rules-migrate.ts";
import { runRulesMigrateCommand } from "../src/cli/rules-migrate-command.ts";
import { ConfigSchema } from "../src/config.ts";
import { LearningStore } from "../src/memory/learnings.ts";

const source = "reviews:\n  path_instructions:\n    - path: src/a.ts\n      instructions: Keep APIs stable\n";
const learning =
  "- id: L-0001\n  kind: rule\n  scope: rule\n  pattern: src/a.ts\n  rule_id: coderabbit:src/a.ts#keep-apis-stable\n  statement: Keep it\n  source: { pr: 1, thread: t, author: me }\n  hits: 0\n  last_hit: null\n  created: 2026-01-01\n";

async function withRepo(files: Record<string, string>, run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "revu-migrate-command-"));
  try {
    for (const [path, text] of Object.entries(files)) {
      await mkdir(join(root, path, ".."), { recursive: true });
      await writeFile(join(root, path), text);
    }
    for (const args of [["init"], ["add", "."]]) {
      const child = Bun.spawn(["git", "-C", root, ...args], { stderr: "pipe" });
      if (await child.exited) throw new Error("git fixture setup failed");
    }
    const remote = Bun.spawn([
      "git",
      "-C",
      root,
      "remote",
      "add",
      "origin",
      "https://github.com/test/revu.git",
    ]);
    if (await remote.exited) throw new Error("git fixture remote setup failed");
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("rules migrate command applies the confirmed combined preview", async () => {
  await withRepo({ ".coderabbit.yaml": source, "src/a.ts": "" }, async (root) => {
    const canonical = await realpath(root);
    const configHome = join(canonical, ".config");
    const store = LearningStore.forRepo("user", "test/revu", canonical, configHome);
    await mkdir(join(store.path, ".."), { recursive: true });
    await writeFile(store.path, learning);
    const result = await cli(root, ["rules", "migrate", "--yes"], configHome);
    expect(result.code).toBe(0);
    const text = result.stdout;
    expect(text).toContain(`--- ${join(canonical, ".revu.yaml")}`);
    expect(text).toContain(`+++ ${join(canonical, ".revu.yaml")}`);
    expect(text).toContain(`--- ${store.path}`);
    expect(text).toContain("rules migration complete: 1 configuration");
    expect(await readFile(join(root, ".coderabbit.yaml"), "utf8")).toBe(source);
  });
});

test("rules migrate command replaces a completed receipt with a fresh scoped plan", async () => {
  await withRepo({ ".coderabbit.yaml": source, "src/a.ts": "" }, async (root) => {
    let prompts = 0;
    await runRulesMigrateCommand({
      repo: root,
      interactive: true,
      confirm: () => {
        prompts++;
        return true;
      },
    });
    await mkdir(join(root, "nested", "src"), { recursive: true });
    await writeFile(join(root, "nested", ".coderabbit.yaml"), source);
    await writeFile(join(root, "nested", "src", "a.ts"), "");
    const output: string[] = [];
    const result = await runRulesMigrateCommand({
      repo: root,
      dir: "nested",
      interactive: true,
      confirm: () => {
        prompts++;
        return true;
      },
      stdout: (line) => output.push(line),
    });
    expect(result.status).toBe("complete");
    expect(prompts).toBe(2);
    expect(output.join("\n")).toContain(join(await realpath(root), "nested", ".revu.yaml"));
    expect(await Bun.file(join(root, "nested", ".revu.yaml")).exists()).toBe(true);
  });
});

test("rules migrate command declines without a journal or publication", async () => {
  await withRepo({ ".coderabbit.yaml": source, "src/a.ts": "" }, async (root) => {
    const output: string[] = [];
    const declined = await runRulesMigrateCommand({
      repo: root,
      interactive: true,
      confirm: () => false,
      stdout: (line) => output.push(line),
    });
    expect(declined).toEqual({ status: "aborted" });
    expect(output).toContain("rules migration aborted");
    expect(await Bun.file(join(root, ".revu.yaml")).exists()).toBe(false);
    expect(await Bun.file(join(root, ".revu", "rules-migrate-v1.json")).exists()).toBe(false);

    const nonTty = await runRulesMigrateCommand({
      repo: root,
      interactive: false,
      confirm: () => {
        throw new Error("confirmation must not be requested");
      },
      stdout: (line) => output.push(line),
    });
    expect(nonTty).toEqual({ status: "aborted" });
    expect(await Bun.file(join(root, ".revu.yaml")).exists()).toBe(false);
    expect(await Bun.file(join(root, ".revu", "rules-migrate-v1.json")).exists()).toBe(false);
  });
});

test("rules migrate command honors --dir", async () => {
  await withRepo({ "nested/.coderabbit.yaml": source, "nested/src/a.ts": "" }, async (root) => {
    const result = await runRulesMigrateCommand({
      repo: root,
      dir: "nested",
      interactive: true,
      confirm: () => true,
    });
    expect(result.status).toBe("complete");
    expect(await Bun.file(join(root, "nested", ".revu.yaml")).exists()).toBe(true);
    expect(await Bun.file(join(root, ".revu.yaml")).exists()).toBe(false);
  });
});

test("rules migrate command recovers an existing pending journal", async () => {
  await withRepo({ ".coderabbit.yaml": source, "src/a.ts": "" }, async (root) => {
    const canonical = await realpath(root);
    const config = join(root, "custom.toml");
    const store = LearningStore.forRepo("repo", "test/revu", canonical);
    await writeFile(config, `[[repos]]\npath = ${JSON.stringify(canonical)}\nlearnings = "repo"\n`);
    const plan = await planRulesMigration({ repo: canonical, learningStore: store });
    const confirmation = await confirmRulesMigration(plan, {
      configs: plan.configs.map((config) => config.destination),
    });
    const finalized = await finalizeRulesMigration(confirmation, true);
    if (finalized.status === "aborted") throw new Error("migration unexpectedly aborted");
    __rulesMigrateTestHooks.afterManifest = () => {
      throw new Error("stop after journal");
    };
    try {
      await expect(applyRulesMigration(finalized)).rejects.toThrow("stop after journal");
    } finally {
      __rulesMigrateTestHooks.afterManifest = undefined;
    }
    const recovered = await runRulesMigrateCommand({
      repo: root,
      configPath: config,
      interactive: true,
      confirm: () => true,
    });
    expect(recovered.status).toBe("complete");
    if (recovered.status !== "complete") throw new Error("migration unexpectedly aborted");
    expect(recovered.configs).toHaveLength(1);
  });
});

test("rules migrate command uses custom config and root learning override", async () => {
  await withRepo(
    {
      ".revu.yaml": "revu:\n  learnings: repo\n",
      ".revu/learnings.yaml": learning.replace("pattern: src/a.ts", "pattern: nested/src/a.ts"),
      "nested/.coderabbit.yaml": source,
      "nested/src/a.ts": "",
    },
    async (root) => {
      const config = join(root, "custom.toml");
      const configHome = join(root, ".config");
      const user = LearningStore.forRepo("user", "test/revu", root, configHome);
      await mkdir(join(user.path, ".."), { recursive: true });
      await writeFile(user.path, learning);
      await writeFile(config, `[[repos]]\npath = ${JSON.stringify(root)}\nlearnings = "user"\n`);
      const result = await cli(
        root,
        ["--config", config, "rules", "migrate", "--dir", "nested", "--yes"],
        configHome,
      );
      expect(result.code).toBe(0);
      expect(await readFile(join(root, ".revu", "learnings.yaml"), "utf8")).toContain("yaml:src/a.ts");
      expect(await readFile(user.path, "utf8")).toBe(learning);
    },
  );
});

test("rules migrate command rejects malformed and symlinked journals", async () => {
  await withRepo({ ".coderabbit.yaml": source, "src/a.ts": "" }, async (root) => {
    const manifest = join(root, ".revu", "rules-migrate-v1.json");
    await mkdir(join(root, ".revu"), { recursive: true });
    await writeFile(manifest, "{}");
    await expect(runRulesMigrateCommand({ repo: root })).rejects.toThrow("invalid migration manifest");
    await rm(manifest);
    await symlink(join(root, ".coderabbit.yaml"), manifest);
    await expect(runRulesMigrateCommand({ repo: root })).rejects.toThrow("symlink");
  });
});

test("rules migrate rejects an unknown runtime profile", async () => {
  await withRepo(
    { ".coderabbit.yaml": source, ".revu.yaml": "revu:\n  profile: missing\n", "src/a.ts": "" },
    async (root) => {
      await expect(
        runRulesMigrateCommand({ repo: root, config: ConfigSchema.parse({ profiles: { careful: {} } }) }),
      ).rejects.toThrow(`unknown profile \"missing\" in ${await realpath(root)}/.revu.yaml`);
    },
  );
});

test("rules migrate dispatches before inspection and preserves rules help", async () => {
  await withRepo({ ".coderabbit.yaml": source, migrate: "", "src/a.ts": "" }, async (root) => {
    const config = join(root, "config.toml");
    await writeFile(config, "repos = []\n");
    const commit = Bun.spawn([
      "git",
      "-C",
      root,
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=test",
      "commit",
      "-m",
      "fixture",
    ]);
    if (await commit.exited) throw new Error("git fixture commit failed");
    const run = (args: string[]) => cli(root, args);
    const [migrate, inspect, literal, help] = await Promise.all([
      run(["--config", config, "rules", "migrate"]),
      run(["--config", config, "rules", "src/a.ts"]),
      run(["--config", config, "rules", "./migrate"]),
      run(["rules", "--help"]),
    ]);
    expect(migrate.code).toBe(0);
    expect(migrate.stdout).toContain("rules migration aborted");
    expect(inspect.code).toBe(0);
    expect(inspect.stdout).toContain("src/a.ts: 1 rule");
    expect(literal.code).toBe(0);
    expect(literal.stdout).toContain("migrate: 0 rules");
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("migrate");
    expect(help.stdout).toContain("<files...>");
  });
});

test("rules migrate CLI forwards custom config to the selected repository store", async () => {
  await withRepo(
    {
      ".revu/learnings.yaml": learning.replace("pattern: src/a.ts", "pattern: nested/src/a.ts"),
      "nested/.coderabbit.yaml": source,
      "nested/src/a.ts": "",
    },
    async (root) => {
      const config = join(root, "custom.toml");
      const sandbox = await mkdtemp(join(root, ".sandbox-"));
      const user = LearningStore.forRepo("user", "test/revu", root, sandbox);
      const userLearning = learning.replace("L-0001", "L-0002").replace("Keep it", "Keep user");
      await mkdir(join(user.path, ".."), { recursive: true });
      await writeFile(user.path, userLearning);
      await writeFile(config, `[[repos]]\npath = ${JSON.stringify(root)}\nlearnings = "repo"\n`);

      const result = await cli(
        root,
        ["--config", config, "rules", "migrate", "--dir", "nested", "--yes"],
        sandbox,
      );

      expect(result.code).toBe(0);
      expect(result.stdout).toContain("rules migration complete: 1 configuration");
      const repoLearning = await readFile(join(root, ".revu", "learnings.yaml"), "utf8");
      expect(repoLearning).toContain("rule_id: yaml:src/a.ts");
      expect(repoLearning).toContain("aliases:");
      expect(repoLearning).toContain("coderabbit:src/a.ts#keep-apis-stable");
      expect(await readFile(user.path, "utf8")).toBe(userLearning);
      expect(await Bun.file(join(root, "nested", ".revu.yaml")).exists()).toBe(true);
    },
  );
});

test("rules CLI inspection honors explicit root ignore overrides", async () => {
  await withRepo({ ".revu.yaml": "revu:\n  ignore: []\n", "src/a.ts": "" }, async (root) => {
    await commit(root);
    const config = join(root, "config.toml");
    await writeFile(config, `[[repos]]\npath = ${JSON.stringify(root)}\nignore = ["src/**"]\n`);

    const rootEmpty = await cli(root, ["--config", config, "rules", "src/a.ts"]);
    expect(rootEmpty.code).toBe(0);
    expect(rootEmpty.stdout).toContain("src/a.ts: 0 rules");
    expect(rootEmpty.stdout).not.toContain("excluded");

    await writeFile(join(root, ".revu.yaml"), "revu:\n  ignore:\n    - src/**\n");
    await writeFile(config, `[[repos]]\npath = ${JSON.stringify(root)}\nignore = []\n`);
    const rootNonempty = await cli(root, ["--config", config, "rules", "src/a.ts"]);
    expect(rootNonempty.code).toBe(0);
    expect(rootNonempty.stdout).toContain("src/a.ts: excluded by repo");
  });
});

test("rules CLI first use creates only on explicit approval", async () => {
  await withRepo({ "src/a.ts": "" }, async (root) => {
    await commit(root);
    const approved = await cli(root, ["rules", "--yes", "src/a.ts"]);
    expect(approved.code).toBe(0);
    expect(await Bun.file(join(root, ".revu.yaml")).text()).toBe(
      "$schema: https://raw.githubusercontent.com/Dev-Lab-Phuket/revu/main/docs/revu.schema.json\nrevu: {}\n",
    );
  });

  await withRepo({ "src/a.ts": "" }, async (root) => {
    await commit(root);
    const declined = await cli(root, ["rules", "src/a.ts"]);
    expect(declined.code).toBe(0);
    expect(await Bun.file(join(root, ".revu.yaml")).exists()).toBe(false);
  });

  await withRepo({ ".coderabbit.yaml": source, "src/a.ts": "" }, async (root) => {
    await commit(root);
    const fallback = await cli(root, ["rules", "src/a.ts"]);
    expect(fallback.code).toBe(0);
    expect(fallback.stdout).toContain("src/a.ts: 1 rule");
    expect(await Bun.file(join(root, ".revu.yaml")).exists()).toBe(false);
  });
});

async function cli(root: string, args: string[], sandbox?: string) {
  const childSandbox = sandbox ?? (await mkdtemp(join(root, ".sandbox-")));
  const env = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[key];
  const proc = Bun.spawn(
    [process.argv[0] ?? "bun", new URL("../src/cli/index.ts", import.meta.url).pathname, ...args],
    {
      cwd: root,
      env: {
        ...env,
        HOME: childSandbox,
        XDG_CONFIG_HOME: childSandbox,
        REVU_STATE_PATH: join(childSandbox, "state.db"),
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  proc.stdin.end();
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`CLI failed (${code}): ${stderr}`);
  return { code, stdout, stderr };
}

async function commit(root: string) {
  const proc = Bun.spawn([
    "git",
    "-C",
    root,
    "-c",
    "user.email=test@example.com",
    "-c",
    "user.name=test",
    "commit",
    "-m",
    "fixture",
  ]);
  if (await proc.exited) throw new Error("git fixture commit failed");
}
