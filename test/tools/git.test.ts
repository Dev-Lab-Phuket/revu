import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetMeter } from "../../src/tools/budget.ts";
import { EvidenceRecorder } from "../../src/tools/evidence.ts";
import { createGitTool } from "../../src/tools/git.ts";

async function root() {
  return mkdtemp(join(tmpdir(), "revu-tools-"));
}
function context(root: string, budget = 10, ignore = ["secret/**"]) {
  return { root, budget: new BudgetMeter(budget), evidence: new EvidenceRecorder(), ignore };
}

describe("git tool", () => {
  test("uses fixed argv, disables external diff drivers, and preserves allowed output", async () => {
    const directory = await root();
    try {
      const calls: string[][] = [];
      let env: NodeJS.ProcessEnv | undefined;
      const git = createGitTool(["diff"], async (argv, options) => {
        calls.push(argv);
        env = options.env;
        return {
          stdout: argv.includes("--name-only") ? "src/a.ts\0" : "ok",
          stderr: "",
          exitCode: 0,
          killedForOutput: false,
        };
      });
      const ctx = context(directory);
      expect(await git.run({ subcommand: "diff", args: ["HEAD", "--", "src/a.ts"] }, ctx)).toMatchObject({
        ok: true,
        output: "ok",
      });
      expect(calls).toEqual([
        ["git", "diff", "HEAD", "--no-ext-diff", "--no-textconv", "--name-only", "-z", "--", "src/a.ts"],
        ["git", "diff", "HEAD", "--no-ext-diff", "--no-textconv", "--", "src/a.ts"],
      ]);
      expect(env?.GIT_DIR).toBeUndefined();
      expect(env?.GIT_EXTERNAL_DIFF).toBeUndefined();
      expect(ctx.evidence.entries[0]).toMatchObject({
        name: "git",
        status: "completed",
        input_omitted: true,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("refuses ignored descendants from diff and show preflights", async () => {
    const directory = await root();
    try {
      for (const input of [
        { subcommand: "diff", args: ["HEAD", "--", "."] },
        { subcommand: "show", args: ["HEAD"] },
      ]) {
        const calls: string[][] = [];
        const git = createGitTool(["diff", "show"], async (argv) => {
          calls.push(argv);
          return { stdout: "secret/a.ts\0", stderr: "", exitCode: 0, killedForOutput: false };
        });
        const ctx = context(directory);
        const result = await git.run(input, ctx);
        expect(result).toEqual({ ok: false, error: "git failed" });
        expect(JSON.stringify(result)).not.toContain("secret/a.ts");
        expect(calls).toHaveLength(1);
        expect(calls[0]).toContain("--no-ext-diff");
        expect(calls[0]).toContain("--no-textconv");
        expect(ctx.evidence.entries[0]).toMatchObject({ name: "git", status: "error" });
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("blame requires one unignored pathspec without a preflight", async () => {
    const directory = await root();
    try {
      const calls: string[][] = [];
      const git = createGitTool(["blame"], async (argv) => {
        calls.push(argv);
        return { stdout: "ok", stderr: "", exitCode: 0, killedForOutput: false };
      });
      expect(await git.run({ subcommand: "blame", args: ["--", "secret/a.ts"] }, context(directory))).toEqual(
        {
          ok: false,
          error: "git failed",
        },
      );
      expect(calls).toHaveLength(0);
      expect(
        await git.run({ subcommand: "blame", args: ["--", "src/a.ts"] }, context(directory)),
      ).toMatchObject({
        ok: true,
        output: "ok",
      });
      expect(calls).toEqual([["git", "blame", "--", "src/a.ts"]]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("log skips name-only preflight while retaining safe argv", async () => {
    const directory = await root();
    try {
      const calls: string[][] = [];
      const git = createGitTool(["log"], async (argv) => {
        calls.push(argv);
        return {
          stdout: argv.includes("--name-only") ? "secret/a.ts\0" : "log output",
          stderr: "",
          exitCode: 0,
          killedForOutput: false,
        };
      });
      expect(await git.run({ subcommand: "log", args: ["-n", "5"] }, context(directory))).toMatchObject({
        ok: true,
        output: "log output",
      });
      expect(calls).toEqual([["git", "log", "-n", "5", "--no-ext-diff", "--no-textconv"]]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("rejects genuine nonzero truncated command and preflight results", async () => {
    const directory = await root();
    try {
      const calls: string[][] = [];
      const git = createGitTool(["diff", "log"], async (argv) => {
        calls.push(argv);
        return { stdout: "partial", stderr: "failure", exitCode: 1, truncated: true, killedForOutput: false };
      });
      const ctx = context(directory);
      expect(await git.run({ subcommand: "log", args: [] }, ctx)).toEqual({ ok: false, error: "git failed" });
      expect(await git.run({ subcommand: "diff", args: [] }, ctx)).toEqual({
        ok: false,
        error: "git failed",
      });
      expect(calls).toHaveLength(2);
      expect(ctx.evidence.entries.every((entry) => entry.status === "error")).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("keeps self-terminated command output but fails closed preflight", async () => {
    const directory = await root();
    try {
      const git = createGitTool(["diff", "log"], async () => ({
        stdout: "partial",
        stderr: "",
        exitCode: 143,
        truncated: true,
        killedForOutput: true,
      }));
      expect(await git.run({ subcommand: "log", args: [] }, context(directory))).toEqual({
        ok: true,
        output: "partial",
        truncated: true,
        notice: "Output truncated after 262144 bytes.",
      });
      expect(await git.run({ subcommand: "diff", args: [] }, context(directory))).toEqual({
        ok: false,
        error: "git failed",
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("refuses a real diff pathspec that includes an ignored changed file", async () => {
    const directory = await root();
    try {
      const runGit = (args: string[]) =>
        Bun.spawnSync(["git", ...args], {
          env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: directory },
        });
      expect(runGit(["init", "--quiet", directory]).exitCode).toBe(0);
      await Bun.write(join(directory, "secret.txt"), "before\n");
      expect(runGit(["-C", directory, "add", "secret.txt"]).exitCode).toBe(0);
      expect(
        runGit([
          "-C",
          directory,
          "-c",
          "user.name=Revu",
          "-c",
          "user.email=revu@example.invalid",
          "commit",
          "--quiet",
          "-m",
          "base",
        ]).exitCode,
      ).toBe(0);
      await Bun.write(join(directory, "secret.txt"), "after\n");

      const result = await createGitTool(["diff"]).run(
        { subcommand: "diff", args: ["--", "."] },
        context(directory, 10, ["secret.txt"]),
      );
      expect(result).toEqual({ ok: false, error: "git failed" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("allows ordinary HEAD ancestry refs", async () => {
    const directory = await root();
    try {
      const calls: string[][] = [];
      const git = createGitTool(["show"], async (argv) => {
        calls.push(argv);
        return {
          stdout: argv.includes("--name-only") ? "src/a.ts\0" : "ok",
          stderr: "",
          exitCode: 0,
          killedForOutput: false,
        };
      });
      for (const ref of ["HEAD~1", "HEAD^"])
        expect(await git.run({ subcommand: "show", args: [ref] }, context(directory))).toMatchObject({
          ok: true,
          output: "ok",
        });
      expect(calls.filter((argv) => !argv.includes("--name-only")).map((argv) => argv[2])).toEqual([
        "HEAD~1",
        "HEAD^",
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("rejects subcommands, external diff options, refs, and path escapes without spawning", async () => {
    const directory = await root();
    try {
      let calls = 0;
      const git = createGitTool(["diff"], async () => {
        calls++;
        return { stdout: "", stderr: "", exitCode: 0, killedForOutput: false };
      });
      const ctx = context(directory);
      for (const input of [
        { subcommand: "status", args: [] },
        { subcommand: "diff", args: ["-c", "diff.external=evil"] },
        { subcommand: "diff", args: ["--ext-diff"] },
        { subcommand: "diff", args: ["--textconv"] },
        { subcommand: "diff", args: ["@{1}"] },
        { subcommand: "diff", args: ["--", "../secret"] },
        { subcommand: "diff", args: ["--", "src/.GIT/config"] },
      ])
        expect(await git.run(input, ctx)).toEqual({ ok: false, error: "git failed" });
      expect(calls).toBe(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("budget exhaustion and abort avoid execution", async () => {
    const directory = await root();
    try {
      let calls = 0;
      const git = createGitTool(["diff"], async () => {
        calls++;
        return { stdout: "", stderr: "", exitCode: 0, killedForOutput: false };
      });
      expect(await git.run({ subcommand: "diff", args: [] }, context(directory, 0))).toEqual({
        ok: false,
        reason: "budget exhausted",
      });
      const abort = new AbortController();
      abort.abort();
      expect(
        await git.run({ subcommand: "diff", args: [] }, { ...context(directory), signal: abort.signal }),
      ).toEqual({
        ok: false,
        error: "aborted",
      });
      expect(calls).toBe(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
