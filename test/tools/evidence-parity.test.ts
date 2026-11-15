import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUDGET_EXHAUSTED, BudgetMeter } from "../../src/tools/budget.ts";
import { EvidenceRecorder } from "../../src/tools/evidence.ts";
import { createGitTool } from "../../src/tools/git.ts";
import { gitnexusContext, gitnexusImpact } from "../../src/tools/gitnexus.ts";
import { readFile, readSignatures } from "../../src/tools/read.ts";
import { createSearchTools } from "../../src/tools/search.ts";
import type { ToolContext } from "../../src/tools/types.ts";

async function fixture(budget = 10): Promise<{ context: ToolContext; dispose(): Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "revu-tools-"));
  return {
    context: { root, budget: new BudgetMeter(budget), evidence: new EvidenceRecorder(), ignore: [] },
    dispose: () => rm(root, { recursive: true, force: true }),
  };
}

describe("tool evidence parity", () => {
  test("matches current OpenCode target and safe-detail semantics", () => {
    const recorder = new EvidenceRecorder();
    const evidence = [
      recorder.record("read_file", { path: "src/file.ts" }, "completed", { path: "src/file.ts" }),
      recorder.record("grep", { pattern: "needle", path: "src/file.ts", glob: "*.ts" }, "completed", {
        path: "src/file.ts",
      }),
      recorder.record("git", { subcommand: "show", args: ["HEAD"] }, "completed"),
      recorder.record(
        "gitnexus_impact",
        { symbol: "Thing.method", file: "src/file.ts", direction: "upstream", depth: 2 },
        "error",
        { path: "src/file.ts", symbol: "Thing.method" },
      ),
      recorder.record("gitnexus_context", { name: "Thing.method", file: "src/file.ts" }, "completed", {
        path: "src/file.ts",
        symbol: "Thing.method",
      }),
    ];
    expect(
      evidence.map(({ name, status, input, input_omitted, input_truncated }) => ({
        name,
        status,
        input,
        input_omitted,
        input_truncated,
      })),
    ).toEqual([
      {
        name: "read",
        status: "completed",
        input: { path: "src/file.ts" },
        input_omitted: undefined,
        input_truncated: undefined,
      },
      {
        name: "grep",
        status: "completed",
        input: { path: "src/file.ts", symbol: "needle" },
        input_omitted: true,
        input_truncated: undefined,
      },
      { name: "git", status: "completed", input: undefined, input_omitted: true, input_truncated: undefined },
      {
        name: "gitnexus_impact",
        status: "error",
        input: { path: "src/file.ts", symbol: "Thing.method" },
        input_omitted: true,
        input_truncated: undefined,
      },
      {
        name: "gitnexus_context",
        status: "completed",
        input: { path: "src/file.ts", symbol: "Thing.method" },
        input_omitted: undefined,
        input_truncated: undefined,
      },
    ]);
    expect(recorder.toolTargets).toEqual([
      { name: "read", path: "src/file.ts" },
      { name: "grep", path: "src/file.ts", symbol: "needle" },
      { name: "gitnexus_impact", path: "src/file.ts", symbol: "Thing.method" },
      { name: "gitnexus_context", path: "src/file.ts", symbol: "Thing.method" },
    ]);
  });

  test("caps symbols and aggregate input detail at 4,096 bytes", () => {
    const recorder = new EvidenceRecorder();
    expect(recorder.record("grep", { pattern: `a${"b".repeat(128)}` }, "completed")).toMatchObject({
      input_omitted: true,
    });
    const path = "a".repeat(1_024);
    for (let index = 0; index < 4; index++)
      expect(recorder.record("read_file", { path }, "completed", { path })).toMatchObject({
        input: { path },
      });
    expect(recorder.truncated).toBe(true);
    expect(recorder.record("read_file", { path: "later" }, "completed", { path: "later" })).toEqual(
      expect.objectContaining({ input_omitted: true }),
    );
    expect(recorder.record("git", undefined, "completed")).toMatchObject({ input_bytes: 4 });
  });

  test("invalid input charges one, records bounded errors, and does no tool work", async () => {
    const setup = await fixture();
    try {
      let launches = 0;
      const search = createSearchTools(async () => {
        launches++;
        return { stdout: "", stderr: "", exitCode: 0 };
      });
      const git = createGitTool(["show"], async () => {
        launches++;
        return { stdout: "", stderr: "", exitCode: 0 };
      });
      const cases = [
        [readFile, { path: "", start_line: 1 }],
        [readSignatures, { path: 1 }],
        [search.grep, { pattern: 1 }],
        [search.glob, { pattern: "" }],
        [search.list, { path: 1 }],
        [git, { subcommand: "show", args: "HEAD" }],
        [gitnexusImpact, { symbol: "target", extra: true }],
        [gitnexusContext, { name: 1 }],
      ] as const;
      for (const [tool, input] of cases)
        expect(await tool.run(input as never, setup.context)).toEqual({ ok: false, error: "invalid input" });
      expect(setup.context.budget.used).toBe(cases.length);
      expect(setup.context.evidence.entries.map((entry) => entry.status)).toEqual(
        Array(cases.length).fill("error"),
      );
      expect(launches).toBe(0);
    } finally {
      await setup.dispose();
    }
  });

  test("invalid input returns BUDGET_EXHAUSTED before evidence or work", async () => {
    const setup = await fixture(0);
    try {
      const search = createSearchTools(async () => {
        throw new Error("should not run");
      });
      const git = createGitTool(["show"], async () => {
        throw new Error("should not run");
      });
      const cases = [
        [readFile, { path: "" }],
        [readSignatures, { path: 1 }],
        [search.grep, { pattern: 1 }],
        [search.glob, { pattern: "" }],
        [search.list, { path: 1 }],
        [git, { subcommand: "show", args: "HEAD" }],
        [gitnexusImpact, { symbol: "target", extra: true }],
        [gitnexusContext, { name: 1 }],
      ] as const;
      for (const [tool, input] of cases)
        expect(await tool.run(input as never, setup.context)).toBe(BUDGET_EXHAUSTED);
      expect(setup.context.evidence.entries).toEqual([]);
    } finally {
      await setup.dispose();
    }
  });
});
