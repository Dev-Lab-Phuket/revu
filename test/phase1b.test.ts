import { describe, expect, test } from "bun:test";
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseUnifiedDiff, prepareBranchInput, prepareStagedInput } from "../src/input/git.ts";
import { assembleInputPack, fillInputPackTemplate } from "../src/input/pack.ts";
import { matchRules } from "../src/rules/coderabbit.ts";
import { resolveRepoConfig } from "../src/rules/config.ts";

async function repo() {
  const dir = await mkdtemp(join(tmpdir(), "revu-phase1b-"));
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "a@example.com"]);
  await git(dir, ["config", "user.name", "A"]);
  await writeFile(join(dir, "a.ts"), "one\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "init"]);
  return dir;
}

describe("phase 1B input", () => {
  test("prepares branch review in disposable worktree", async () => {
    const dir = await repo();
    try {
      await writeFile(join(dir, "a.ts"), "one\ntwo\n");
      await git(dir, ["commit", "-am", "change"]);
      const input = await prepareBranchInput(dir, "HEAD~1");
      try {
        expect(input.cwd).not.toBe(dir);
        expect(input.changed_files).toEqual(["a.ts"]);
        expect(input.hunks[0]?.added_lines).toEqual([2]);
        expect(await readFile(join(input.cwd, "a.ts"), "utf8")).toBe("one\ntwo\n");
      } finally {
        await input.cleanup();
      }
      await expect(access(input.cwd)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("prepares staged snapshot without dev checkout edits", async () => {
    const dir = await repo();
    try {
      await writeFile(join(dir, "a.ts"), "one\nstaged\n");
      await git(dir, ["add", "a.ts"]);
      await writeFile(join(dir, "a.ts"), "one\nstaged\nunstaged\n");
      const input = await prepareStagedInput(dir);
      try {
        expect(input.mode).toBe("staged");
        expect(await readFile(join(input.cwd, "a.ts"), "utf8")).toBe("one\nstaged\n");
        expect(await readFile(join(dir, "a.ts"), "utf8")).toContain("unstaged");
      } finally {
        await input.cleanup();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("prepares staged deletion, rename, and hostile git env safely", async () => {
    const dir = await repo();
    const badIndex = join(dir, "bad-index");
    const oldEnv = { GIT_EXTERNAL_DIFF: Bun.env.GIT_EXTERNAL_DIFF, GIT_INDEX_FILE: Bun.env.GIT_INDEX_FILE };
    Object.assign(Bun.env, { GIT_EXTERNAL_DIFF: "false", GIT_INDEX_FILE: badIndex });
    try {
      await writeFile(join(dir, "gone.ts"), "gone\n");
      await writeFile(join(dir, "old name.ts"), "old\n");
      await git(dir, ["add", "."]);
      await git(dir, ["commit", "-m", "more"]);
      await rm(join(dir, "gone.ts"));
      await git(dir, ["mv", "old name.ts", "new ü.ts"]);
      await writeFile(join(dir, "new ü.ts"), "new\n");
      await git(dir, ["add", "-A"]);
      const input = await prepareStagedInput(dir);
      try {
        await expect(access(join(input.cwd, "gone.ts"))).rejects.toThrow();
        await expect(access(join(input.cwd, "old name.ts"))).rejects.toThrow();
        expect(await readFile(join(input.cwd, "new ü.ts"), "utf8")).toBe("new\n");
        expect(input.changed_files).toEqual(["gone.ts", "new ü.ts", "old name.ts"]);
      } finally {
        await input.cleanup();
      }
      await expect(access(badIndex)).rejects.toThrow();
    } finally {
      // biome-ignore lint/performance/noDelete: restore absent env exactly
      if (oldEnv.GIT_EXTERNAL_DIFF === undefined) delete Bun.env.GIT_EXTERNAL_DIFF;
      else Bun.env.GIT_EXTERNAL_DIFF = oldEnv.GIT_EXTERNAL_DIFF;
      // biome-ignore lint/performance/noDelete: restore absent env exactly
      if (oldEnv.GIT_INDEX_FILE === undefined) delete Bun.env.GIT_INDEX_FILE;
      else Bun.env.GIT_INDEX_FILE = oldEnv.GIT_INDEX_FILE;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("staged rules can be read from prepared snapshot", async () => {
    const dir = await repo();
    try {
      await writeFile(
        join(dir, ".coderabbit.yaml"),
        "reviews:\n  path_instructions:\n    - path: '*.ts'\n      instructions: staged rule\n",
      );
      await git(dir, ["add", ".coderabbit.yaml"]);
      const input = await prepareStagedInput(dir);
      try {
        const rules = (await matchRules(input.cwd, ["a.ts"])).get("a.ts") ?? [];
        expect(rules[0]?.instructions).toBe("staged rule");
      } finally {
        await input.cleanup();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("uses merge-base sha for diverged branch input", async () => {
    const dir = await repo();
    try {
      const base = await gitOut(dir, ["rev-parse", "HEAD"]);
      await writeFile(join(dir, "a.ts"), "one\nmain\n");
      await git(dir, ["commit", "-am", "main"]);
      await git(dir, ["checkout", "-b", "feature", base]);
      await writeFile(join(dir, "a.ts"), "one\nfeature\n");
      await git(dir, ["commit", "-am", "feature"]);
      const input = await prepareBranchInput(dir, "main");
      try {
        expect(input.base_sha).toBe(base);
        expect(input.changed_files).toEqual(["a.ts"]);
      } finally {
        await input.cleanup();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("ignores diff prefix config and keeps path mapping", async () => {
    const dir = await repo();
    try {
      await git(dir, ["config", "diff.mnemonicPrefix", "true"]);
      await git(dir, ["config", "diff.noprefix", "true"]);
      await writeFile(join(dir, "a.ts"), "one\nconfigured\n");
      await git(dir, ["commit", "-am", "configured"]);
      const input = await prepareBranchInput(dir, "HEAD~1");
      try {
        expect(input.changed_files).toEqual(["a.ts"]);
        expect(input.hunks[0]?.file).toBe("a.ts");
      } finally {
        await input.cleanup();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("prepares staged binary file without textual hunk", async () => {
    const dir = await repo();
    const bytes = new Uint8Array([0, 1, 2, 255]);
    try {
      await Bun.write(join(dir, "image.bin"), bytes);
      await git(dir, ["add", "image.bin"]);
      const input = await prepareStagedInput(dir);
      try {
        expect(input.changed_files).toContain("image.bin");
        expect(new Uint8Array(await Bun.file(join(input.cwd, "image.bin")).arrayBuffer())).toEqual(bytes);
        expect(input.hunks.some((hunk) => hunk.file === "image.bin")).toBe(false);
      } finally {
        await input.cleanup();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("parses hunk body prefixes and added line numbers", () => {
    const hunks = parseUnifiedDiff(
      [
        "diff --git a/a.ts b/a.ts",
        "--- a/a.ts",
        "+++ b/a.ts",
        "@@ -1,2 +1,5 @@",
        " one",
        "+diff --git a/x b/x",
        "++++ not a header",
        "+two",
        " old",
      ].join("\n"),
    );
    expect(hunks[0]?.added_lines).toEqual([2, 3, 4]);
    expect(hunks[0]?.text).toContain("+diff --git a/x b/x");
  });
});

describe("phase 1B rules", () => {
  test("matches nearest monorepo config and caps safe docs", async () => {
    const dir = await repo();
    try {
      await mkdir(join(dir, "apps/web/src"), { recursive: true });
      await mkdir(join(dir, "apps/web/docs"), { recursive: true });
      await writeFile(
        join(dir, ".coderabbit.yaml"),
        "reviews:\n  path_instructions:\n    - path: '**/*.ts'\n      instructions: root rule\n",
      );
      await writeFile(
        join(dir, "apps/web/.coderabbit.yaml"),
        "reviews:\n  path_instructions:\n    - path: 'src/**/*.ts'\n      instructions: First rule see docs/rule.md and ../secret.md\n    - path: 'src/a.ts'\n      instructions: Second rule\n",
      );
      await writeFile(join(dir, "apps/web/docs/rule.md"), "abcdef");
      await writeFile(join(dir, "apps/secret.md"), "secret");
      const matches = await matchRules(dir, ["apps/web/src/a.ts"], 1);
      const rules = matches.get("apps/web/src/a.ts") ?? [];
      expect(rules.map((r) => r.rule_id)).toEqual([
        "coderabbit:src/**/*.ts#first-rule-see-docs-rule-md-and-secret-md",
        "coderabbit:src/a.ts#second-rule",
      ]);
      expect(rules[0]?.source).toBe(await realpath(join(dir, "apps/web/.coderabbit.yaml")));
      expect(rules[0]?.docs).toEqual([{ path: "apps/web/docs/rule.md", text: "abcd" }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("fails malformed yaml with source path", async () => {
    const dir = await repo();
    try {
      await writeFile(join(dir, ".coderabbit.yaml"), "reviews: [");
      await expect(matchRules(dir, ["a.ts"])).rejects.toThrow(/.coderabbit.yaml: invalid YAML/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("treats runtime-only revu config and absent path instructions as empty rules", async () => {
    const dir = await repo();
    try {
      await writeFile(
        join(dir, ".coderabbit.yaml"),
        "reviews:\n  path_instructions:\n    - path: '*.ts'\n      instructions: fallback rule\n",
      );
      await writeFile(join(dir, ".revu.yaml"), "revu:\n  profile: standard\n");
      expect((await matchRules(dir, ["a.ts"])).get("a.ts")).toEqual([]);
      await writeFile(join(dir, ".revu.yaml"), "reviews: {}\n");
      expect((await matchRules(dir, ["a.ts"])).get("a.ts")).toEqual([]);
      for (const value of ["invalid", "null", ""]) {
        await writeFile(join(dir, ".revu.yaml"), `reviews:\n  path_instructions: ${value}\n`);
        await expect(matchRules(dir, ["a.ts"])).rejects.toThrow(
          /.revu.yaml: reviews.path_instructions must be an array/,
        );
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("prefers nearest revu aliases and reports shadowed candidates", async () => {
    const dir = await repo();
    try {
      await mkdir(join(dir, "apps/web/src"), { recursive: true });
      await writeFile(join(dir, ".coderabbit.yaml"), "root");
      await writeFile(join(dir, "apps/web/.revu.yml"), "nested");
      await writeFile(join(dir, "apps/web/.coderabbit.yaml"), "fallback");
      const config = await resolveRepoConfig("apps/web/src/a.ts", async (path) =>
        readFile(join(dir, path), "utf8").catch(() => undefined),
      );
      expect(config).toEqual({
        path: "apps/web/.revu.yml",
        dir: "apps/web",
        source: "yaml",
        text: "nested",
        ignored: ["apps/web/.coderabbit.yaml"],
      });
      await writeFile(join(dir, "apps/web/.revu.yml"), "reviews: [");
      await writeFile(join(dir, "apps/web/.coderabbit.yaml"), "reviews:\n  path_instructions: []\n");
      await expect(matchRules(dir, ["apps/web/src/a.ts"])).rejects.toThrow(/.revu.yml: invalid YAML/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("keeps CodeRabbit source beneath a revu-named directory", async () => {
    const dir = await repo();
    try {
      await mkdir(join(dir, "apps/.revu.segment/src"), { recursive: true });
      await writeFile(
        join(dir, "apps/.revu.segment/.coderabbit.yaml"),
        "reviews:\n  path_instructions:\n    - path: 'src/**/*.ts'\n      instructions: CodeRabbit source\n",
      );
      const file = "apps/.revu.segment/src/a.ts";
      const config = await resolveRepoConfig(file, async (path) =>
        readFile(join(dir, path), "utf8").catch(() => undefined),
      );
      expect(config?.source).toBe("coderabbit");
      expect((await matchRules(dir, [file])).get(file)?.[0]?.rule_id).toBe(
        "coderabbit:src/**/*.ts#coderabbit-source",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("omits symlink docs", async () => {
    const dir = await repo();
    try {
      await symlink("/etc/passwd", join(dir, "bad.md"));
      await writeFile(
        join(dir, ".coderabbit.yaml"),
        "reviews:\n  path_instructions:\n    - path: '*.ts'\n      instructions: See bad.md\n",
      );
      const rules = (await matchRules(dir, ["a.ts"])).get("a.ts") ?? [];
      expect(rules[0]?.docs).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("matches dotfiles and keeps repeated docs available for pack dedupe", async () => {
    const dir = await repo();
    try {
      await writeFile(join(dir, ".env"), "A=1\n");
      await writeFile(join(dir, "rule.md"), "shared");
      await writeFile(
        join(dir, ".coderabbit.yaml"),
        "reviews:\n  path_instructions:\n    - path: '.env'\n      instructions: See rule.md\n    - path: '*.ts'\n      instructions: Also see rule.md\n",
      );
      const matches = await matchRules(dir, [".env", "a.ts"]);
      expect(matches.get(".env")?.[0]?.docs[0]?.text).toBe("shared");
      expect(matches.get("a.ts")?.[0]?.docs[0]?.text).toBe("shared");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("extracts review conventions from base-commit AGENTS and CLAUDE files", async () => {
    const dir = await repo();
    try {
      await mkdir(join(dir, "apps/web/src"), { recursive: true });
      await writeFile(
        join(dir, "AGENTS.md"),
        "bun\nModel strings come from config; defaults remain OpenAI.\n<!-- review-exclude:start -->Never launch the isolated engine with the global config.<!-- review-exclude:end -->\nstate\n",
      );
      await writeFile(join(dir, "CLAUDE.md"), "read-only\n");
      await writeFile(join(dir, "apps/web/AGENTS.md"), "nested agents\n");
      await writeFile(join(dir, "apps/web/CLAUDE.md"), "nested read-only\n");
      await writeFile(join(dir, "apps/web/src/a.ts"), "one\n");
      await git(dir, ["add", "."]);
      await git(dir, ["commit", "-m", "conventions"]);
      const base = await gitOut(dir, ["rev-parse", "HEAD"]);
      await writeFile(join(dir, "AGENTS.md"), "worktree agents\n");

      const matches = await matchRules(dir, ["a.ts", "apps/web/src/a.ts"], 4_000, { baseSha: base });
      const rootRules = matches.get("a.ts") ?? [];
      const nestedRules = matches.get("apps/web/src/a.ts") ?? [];

      expect(rootRules.map((rule) => rule.rule_id)).toEqual(["agents:AGENTS.md", "agents:CLAUDE.md"]);
      expect(nestedRules.map((rule) => rule.rule_id)).toEqual([
        "agents:AGENTS.md",
        "agents:CLAUDE.md",
        "agents:apps/web/AGENTS.md",
        "agents:apps/web/CLAUDE.md",
      ]);
      expect(rootRules[0]?.instructions).toContain("bun");
      expect(rootRules[0]?.instructions).toContain("Model strings come from config");
      expect(rootRules[0]?.instructions).toContain("defaults remain OpenAI");
      expect(rootRules[0]?.instructions).toContain("state");
      expect(rootRules[0]?.instructions).not.toContain("isolated engine");
      expect(rootRules[0]?.instructions).not.toContain("worktree agents");
      expect(rootRules[1]?.instructions).toBe("read-only");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("strips balanced review-exclude blocks, preserves unmatched markers, caps, and switches off", async () => {
    const dir = await repo();
    try {
      await writeFile(
        join(dir, "AGENTS.md"),
        `keep
<!-- review-exclude:start -->isolated engine<!-- review-exclude:end -->
state
<!-- review-exclude:start -->engine instructions<!-- review-exclude:end -->
<!-- review-exclude:start -->keep unmatched
${"x".repeat(20)}`,
      );
      await git(dir, ["add", "AGENTS.md"]);
      await git(dir, ["commit", "-m", "agents"]);
      const base = await gitOut(dir, ["rev-parse", "HEAD"]);

      const full = (await matchRules(dir, ["a.ts"], 100, { baseSha: base })).get("a.ts") ?? [];
      const capped = (await matchRules(dir, ["a.ts"], 1, { baseSha: base })).get("a.ts") ?? [];
      const off =
        (await matchRules(dir, ["a.ts"], 1, { baseSha: base, agentsMdRules: false })).get("a.ts") ?? [];

      expect(full[0]?.instructions).toContain("keep");
      expect(full[0]?.instructions).toContain("state");
      expect(full[0]?.instructions).toContain("<!-- review-exclude:start -->keep unmatched");
      expect(full[0]?.instructions).not.toContain("isolated engine");
      expect(full[0]?.instructions).not.toContain("engine instructions");
      expect(capped[0]?.instructions).toBe("keep");
      expect(off).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("omits an empty excluded convention", async () => {
    const dir = await repo();
    try {
      await writeFile(
        join(dir, "CLAUDE.md"),
        "<!-- review-exclude:start -->engine only<!-- review-exclude:end -->",
      );
      await git(dir, ["add", "CLAUDE.md"]);
      await git(dir, ["commit", "-m", "claude"]);
      const base = await gitOut(dir, ["rev-parse", "HEAD"]);
      expect((await matchRules(dir, ["a.ts"], 4_000, { baseSha: base })).get("a.ts")).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("missing convention files add no rules", async () => {
    const dir = await repo();
    try {
      const base = await gitOut(dir, ["rev-parse", "HEAD"]);
      expect((await matchRules(dir, ["a.ts"], 4_000, { baseSha: base })).get("a.ts")).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("phase 1B prompt pack", () => {
  test("assembles stable pack without absolute paths", async () => {
    const pack = await assembleInputPack(
      {
        repo: "/tmp/repo",
        cwd: "/tmp/worktree",
        mode: "branch",
        base_sha: "base",
        head_sha: "head",
        changed_files: ["a.ts"],
        hunks: [
          {
            file: "a.ts",
            text: "@@ -1 +1,5 @@\n one\n+```\n+$`\n+{{name}}\n+two",
            new_start: 1,
            new_lines: 5,
            added_lines: [2, 3, 4, 5],
          },
        ],
      },
      new Map([
        [
          "a.ts",
          [
            {
              rule_id: "coderabbit:**/*.ts#rule",
              path: "**/*.ts",
              instructions: "Rule",
              source: "/tmp/repo/.coderabbit.yaml",
              docs: [{ path: "docs/rule.md", text: "Body" }],
            },
          ],
        ],
      ]),
    );
    expect(pack).toContain("## Diff hunks in scope");
    expect(pack).toContain("coderabbit:**/*.ts#rule");
    expect(pack).not.toContain("/tmp/repo/.coderabbit.yaml");
    expect(pack).toContain("````diff\n@@ -1 +1,5");
    expect(pack).toContain("+$`");
    expect(pack).toContain("+{{name}}");
    expect(pack.match(/Body/g)?.length).toBe(1);
  });

  test("rejects unknown trusted-template placeholder", () => {
    expect(() => fillInputPackTemplate("{{mode}} {{unknown}}", { mode: "branch" })).toThrow(
      "unknown prompt placeholder: {{unknown}}",
    );
  });

  test("replaces repeated known placeholders", () => {
    expect(fillInputPackTemplate("{{mode}}/{{mode}}", { mode: "branch" })).toBe("branch/branch");
  });
});

async function git(cwd: string, args: string[]) {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(stderr);
}

async function gitOut(cwd: string, args: string[]) {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(stderr);
  return stdout.trimEnd();
}
