import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isValidToolEvidence } from "../../src/provenance.ts";
import { BUDGET_EXHAUSTED, BudgetMeter } from "../../src/tools/budget.ts";
import { EvidenceRecorder } from "../../src/tools/evidence.ts";
import { createGitTool } from "../../src/tools/git.ts";
import { gitnexusImpact } from "../../src/tools/gitnexus.ts";
import { readFile, readSignatures } from "../../src/tools/read.ts";
import { createSearchTools, glob, list } from "../../src/tools/search.ts";
import type { ToolContext, ToolDefinition } from "../../src/tools/types.ts";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "revu-tools-"));
  const context = (budget = 10): ToolContext => ({
    root,
    budget: new BudgetMeter(budget),
    evidence: new EvidenceRecorder(),
    ignore: [],
  });
  return { root, context, dispose: () => rm(root, { recursive: true, force: true }) };
}

describe("Phase 2 tool conformance", () => {
  test("exports expected names, weights, and input schemas", () => {
    const git = createGitTool(["show"]);
    const definitions: Array<[ToolDefinition<unknown, unknown>, unknown, number]> = [
      [readFile, { path: "file.ts" }, 3],
      [readSignatures, { path: "file.ts" }, 1],
      [createSearchTools().grep, { pattern: "needle" }, 1],
      [glob, { pattern: "**/*.ts" }, 1],
      [list, {}, 1],
      [git, { subcommand: "show", args: ["HEAD"] }, 1],
      [gitnexusImpact, { symbol: "target" }, 1],
    ];

    expect(
      definitions.map(([tool, input, weight]) => ({
        name: tool.name,
        input: tool.schema.parse(input),
        weight: tool.weight(input),
      })),
    ).toEqual([
      { name: "read_file", input: { path: "file.ts" }, weight: 3 },
      { name: "read_signatures", input: { path: "file.ts" }, weight: 1 },
      { name: "grep", input: { pattern: "needle" }, weight: 1 },
      { name: "glob", input: { pattern: "**/*.ts" }, weight: 1 },
      { name: "list", input: {}, weight: 1 },
      { name: "git", input: { subcommand: "show", args: ["HEAD"] }, weight: 1 },
      { name: "gitnexus_impact", input: { symbol: "target", direction: "upstream", depth: 2 }, weight: 1 },
    ]);
  });

  test("returns the exhausted singleton before representative tool work", async () => {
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
      const log = join(setup.root, "launched");
      await mkdir(join(setup.root, ".gitnexus"));
      await writeFile(
        join(setup.root, ".gitnexus/run.cjs"),
        `require("node:fs").writeFileSync(${JSON.stringify(log)}, "launched")`,
      );

      const readContext = setup.context(0);
      const grepContext = setup.context(0);
      const gitContext = setup.context(0);
      const gitnexusContext = setup.context(0);
      expect(await readFile.run({ path: "missing.ts" }, readContext)).toBe(BUDGET_EXHAUSTED);
      expect(await search.grep.run({ pattern: "needle" }, grepContext)).toBe(BUDGET_EXHAUSTED);
      expect(await git.run({ subcommand: "show", args: ["HEAD"] }, gitContext)).toBe(BUDGET_EXHAUSTED);
      expect(await gitnexusImpact.run({ symbol: "target" }, gitnexusContext)).toBe(BUDGET_EXHAUSTED);
      expect(
        [readContext, grepContext, gitContext, gitnexusContext].flatMap(
          (context) => context.evidence.entries,
        ),
      ).toEqual([]);
      expect(launches).toBe(0);
      expect(existsSync(log)).toBe(false);
    } finally {
      await setup.dispose();
    }
  });

  test("whole-file reads refuse insufficient budget before recording evidence", async () => {
    const setup = await fixture();
    try {
      await writeFile(join(setup.root, "file.ts"), "export const value = 1;\n");
      const context = setup.context(2);
      expect(await readFile.run({ path: "file.ts" }, context)).toBe(BUDGET_EXHAUSTED);
      expect(context.evidence.entries).toEqual([]);
      expect({
        used: context.budget.used,
        remaining: context.budget.remaining,
        exhausted: context.budget.exhausted,
      }).toEqual({
        used: 0,
        remaining: 2,
        exhausted: true,
      });
    } finally {
      await setup.dispose();
    }
  });

  test("records valid success and error evidence", async () => {
    const setup = await fixture();
    try {
      await writeFile(join(setup.root, "file.ts"), "export const value = 1;\n");
      const context = setup.context();
      expect(await readFile.run({ path: "file.ts" }, context)).toMatchObject({ ok: true });
      expect(await readFile.run({ path: "missing.ts" }, context)).toEqual({
        ok: false,
        error: "read failed",
      });
      expect(context.evidence.entries.map((entry) => entry.status)).toEqual(["completed", "error"]);
      expect(context.evidence.entries.every(isValidToolEvidence)).toBe(true);
    } finally {
      await setup.dispose();
    }
  });

  // Detailed caps, sandbox, ignore, and .git behavior remains covered by read/search/git lane tests.
});
