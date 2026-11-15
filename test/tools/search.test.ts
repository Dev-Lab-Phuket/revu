import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetMeter } from "../../src/tools/budget.ts";
import { EvidenceRecorder } from "../../src/tools/evidence.ts";
import { createSearchTools } from "../../src/tools/search.ts";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "revu-tools-"));
  const outside = await mkdtemp(join(tmpdir(), "revu-tools-outside-"));
  await mkdir(join(root, "src"));
  await mkdir(join(root, ".git"));
  await writeFile(join(root, "src/a.ts"), "needle");
  await writeFile(join(root, "skip.ts"), "needle");
  await writeFile(join(outside, "secret.ts"), "needle");
  await symlink(join(outside, "secret.ts"), join(root, "escape.ts"));
  return { root, outside };
}
function context(root: string, budget = 10) {
  return { root, budget: new BudgetMeter(budget), evidence: new EvidenceRecorder(), ignore: ["skip.ts"] };
}

describe("search tools", () => {
  test("grep passes literal arguments without a shell, caps globally, and records evidence", async () => {
    const { root, outside } = await fixture();
    try {
      const calls: unknown[] = [];
      const events = Array.from({ length: 101 }, (_, index) =>
        JSON.stringify({
          type: "match",
          data: { path: { text: "src/a.ts" }, line_number: index + 1, lines: { text: "needle\n" } },
        }),
      ).join("\n");
      const tools = createSearchTools(async (argv, options) => {
        calls.push({ argv, options });
        return { stdout: events, stderr: "", exitCode: 0, truncated: true, killedForOutput: false };
      });
      const ctx = context(root);
      const result = await tools.grep.run({ pattern: "$(no-shell);*", path: "src/a.ts", glob: "*.ts" }, ctx);
      expect(result).toMatchObject({ ok: true, truncated: true });
      expect((result as { matches: string[] }).matches).toHaveLength(100);
      expect(calls).toHaveLength(1);
      expect((calls[0] as { argv: string[] }).argv).toContain("$(no-shell);*");
      expect((calls[0] as { argv: string[] }).argv).toContain("--no-config");
      expect((result as { truncated: boolean }).truncated).toBe(true);
      expect(ctx.evidence.entries[0]).toMatchObject({
        name: "grep",
        status: "completed",
        input: { path: "src/a.ts" },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("grep keeps captured matches when bounded output terminates rg", async () => {
    const { root, outside } = await fixture();
    try {
      const stdout = JSON.stringify({
        type: "match",
        data: { path: { text: "src/a.ts" }, line_number: 1, lines: { text: "needle\n" } },
      });
      const tools = createSearchTools(async () => ({
        stdout,
        stderr: "",
        exitCode: 143,
        truncated: true,
        killedForOutput: true,
      }));
      await expect(tools.grep.run({ pattern: "needle" }, context(root))).resolves.toEqual({
        ok: true,
        matches: ["src/a.ts:1:needle"],
        truncated: true,
        notice: "Output truncated after 100 matches or 262144 bytes.",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("grep rejects truncated nonzero output without a self-kill", async () => {
    const { root, outside } = await fixture();
    try {
      const tools = createSearchTools(async () => ({
        stdout: "",
        stderr: "failure",
        exitCode: 143,
        truncated: true,
        killedForOutput: false,
      }));
      await expect(tools.grep.run({ pattern: "needle" }, context(root))).resolves.toEqual({
        ok: false,
        error: "grep failed",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("grep rejects unexpected exit codes when output is complete", async () => {
    const { root, outside } = await fixture();
    try {
      const tools = createSearchTools(async () => ({
        stdout: "",
        stderr: "",
        exitCode: 2,
        truncated: false,
        killedForOutput: false,
      }));
      await expect(tools.grep.run({ pattern: "needle" }, context(root))).resolves.toEqual({
        ok: false,
        error: "grep failed",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("glob and root list exclude ignored, git, and escaping symlinks", async () => {
    const { root, outside } = await fixture();
    try {
      const tools = createSearchTools();
      await expect(tools.glob.run({ pattern: "**/*.ts" }, context(root))).resolves.toMatchObject({
        paths: ["src/a.ts"],
      });
      await expect(tools.list.run({}, context(root))).resolves.toMatchObject({ paths: ["src"] });
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("glob returns logical symlink aliases but excludes aliases of ignored targets", async () => {
    const { root, outside } = await fixture();
    try {
      await writeFile(join(root, "target.txt"), "");
      await writeFile(join(root, "target.ts"), "");
      await symlink("target.txt", join(root, "alias.ts"));
      await symlink("target.txt", join(root, "alias-one.ts"));
      await symlink("target.txt", join(root, "alias-two.ts"));
      await symlink("target.ts", join(root, "alias.txt"));
      await symlink("skip.ts", join(root, "ignored-alias.ts"));

      await expect(createSearchTools().glob.run({ pattern: "**/*.ts" }, context(root))).resolves.toEqual({
        ok: true,
        paths: ["alias-one.ts", "alias-two.ts", "alias.ts", "src/a.ts", "target.ts"],
        truncated: false,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("glob prunes ignored directory namespaces without pruning for extension ignores", async () => {
    const { root, outside } = await fixture();
    try {
      await mkdir(join(root, "generated", "nested"), { recursive: true });
      await writeFile(join(root, "generated", "nested", "ignored.ts"), "");
      await writeFile(join(root, "zz-eligible.ts"), "");

      await expect(
        createSearchTools().glob.run(
          { pattern: "**/*.ts" },
          { ...context(root), ignore: ["skip.ts", "**/generated/**"] },
        ),
      ).resolves.toEqual({ ok: true, paths: ["src/a.ts", "zz-eligible.ts"], truncated: false });

      await mkdir(join(root, "assets"));
      await writeFile(join(root, "assets", "keep.ts"), "");
      await expect(
        createSearchTools().glob.run(
          { pattern: "**/*.ts" },
          { ...context(root), ignore: ["skip.ts", "**/*.png"] },
        ),
      ).resolves.toMatchObject({
        paths: ["assets/keep.ts", "generated/nested/ignored.ts", "src/a.ts", "zz-eligible.ts"],
        truncated: false,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("budget refusal performs no process work", async () => {
    const { root, outside } = await fixture();
    try {
      let calls = 0;
      const tools = createSearchTools(async () => {
        calls++;
        return { stdout: "", stderr: "", exitCode: 1, killedForOutput: false };
      });
      expect(await tools.grep.run({ pattern: "x" }, context(root, 0))).toEqual({
        ok: false,
        reason: "budget exhausted",
      });
      expect(calls).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("glob finds a late match after 1,000 entries while retaining caps and abort checks", async () => {
    const { root, outside } = await fixture();
    try {
      const tools = createSearchTools();
      for (let index = 0; index <= 1_000; index++) await writeFile(join(root, `entry-${index}.txt`), "");
      await writeFile(join(root, "zz-late.ts"), "");
      await expect(tools.glob.run({ pattern: "**/*.ts" }, context(root))).resolves.toEqual({
        ok: true,
        paths: ["src/a.ts", "zz-late.ts"],
        truncated: false,
      });
      let checks = 0;
      const signal = {
        get aborted() {
          return ++checks > 2;
        },
      } as AbortSignal;
      expect(await tools.glob.run({ pattern: "**/*" }, { ...context(root), signal })).toEqual({
        ok: false,
        error: "aborted",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test.skipIf(!Bun.which("rg"))("grep uses rg JSON while excluding git and ignored paths", async () => {
    const { root, outside } = await fixture();
    try {
      await writeFile(join(root, ".git/hidden.ts"), "needle");
      const result = await createSearchTools().grep.run(
        { pattern: "needle", glob: "**/*.ts" },
        context(root),
      );
      expect(result).toEqual({ ok: true, matches: ["src/a.ts:1:needle"], truncated: false });
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });
});
