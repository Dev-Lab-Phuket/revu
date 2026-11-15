import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { MAX_PROVENANCE_TOOL_EVIDENCE, isValidToolEvidence } from "../../src/provenance.ts";
import { BUDGET_EXHAUSTED, BudgetMeter } from "../../src/tools/budget.ts";
import { EvidenceRecorder } from "../../src/tools/evidence.ts";
import { canonicalWorktreeRoot, resolveToolPath } from "../../src/tools/path.ts";
import { runProcess } from "../../src/tools/process.ts";
import type { ToolDefinition } from "../../src/tools/types.ts";

describe("runner architecture phase 2 foundation", () => {
  test("path sandbox accepts in-root paths and rejects unsafe paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "revu-tools-"));
    const outside = await mkdtemp(join(tmpdir(), "revu-tools-outside-"));
    try {
      await mkdir(join(root, "src"));
      await mkdir(join(root, ".git"), { recursive: true });
      await mkdir(join(root, ".GIT"), { recursive: true });
      await writeFile(join(root, "src/file.ts"), "ok");
      await writeFile(join(root, ".git/config"), "[core]\n\trepositoryformatversion = 0\n");
      await writeFile(join(root, ".GIT/config"), "[core]\n\trepositoryformatversion = 0\n");
      await writeFile(join(outside, "secret"), "no");
      await symlink(join(root, "src/file.ts"), join(root, "linked"));
      await symlink(join(outside, "secret"), join(root, "escape"));
      const canonical = await canonicalWorktreeRoot(root);
      expect(await resolveToolPath(canonical, "src/file.ts")).toMatchObject({ path: "src/file.ts" });
      expect(await resolveToolPath(canonical, "linked")).toMatchObject({ path: "src/file.ts" });
      await expect(resolveToolPath(canonical, "/tmp/no")).rejects.toThrow();
      await expect(resolveToolPath(canonical, "../no")).rejects.toThrow();
      await expect(resolveToolPath(canonical, ".git/config")).rejects.toThrow();
      await expect(resolveToolPath(canonical, ".GIT/config")).rejects.toThrow();
      await expect(resolveToolPath(canonical, "missing")).rejects.toThrow();
      await expect(resolveToolPath(canonical, "escape")).rejects.toThrow();
      await expect(resolveToolPath(canonical, "src/file.ts", ["**/*.ts"])).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("budget charges atomically and refuses without executing", async () => {
    const budget = new BudgetMeter(2);
    const charges = await Promise.all(
      Array.from({ length: 3 }, () => Promise.resolve().then(() => budget.charge(1))),
    );
    expect(charges.filter((charge) => charge.ok)).toHaveLength(2);
    expect(charges.find((charge) => !charge.ok)).toBe(BUDGET_EXHAUSTED);
    expect({ used: budget.used, remaining: budget.remaining, exhausted: budget.exhausted }).toEqual({
      used: 2,
      remaining: 0,
      exhausted: true,
    });
    let executed = 0;
    if (budget.charge(1).ok) executed++;
    expect(executed).toBe(0);
    expect(() => budget.charge(0)).toThrow();
  });

  test("budget rejects an unfundable charge without obscuring the remaining balance", () => {
    const budget = new BudgetMeter(2);
    expect(budget.charge(3)).toBe(BUDGET_EXHAUSTED);
    expect({ used: budget.used, remaining: budget.remaining, exhausted: budget.exhausted }).toEqual({
      used: 0,
      remaining: 2,
      exhausted: true,
    });
    expect(budget.charge(1)).toBe(BUDGET_EXHAUSTED);
  });

  test("evidence has current provenance parity and bounded details", () => {
    const recorder = new EvidenceRecorder();
    const input = { z: 1, nested: { b: 2, a: 1 } };
    const evidence = recorder.record("read_file", input, "completed", {
      path: "src/file.ts",
      symbol: "Thing.method",
    });
    const serialized = '{"nested":{"a":1,"b":2},"z":1}';
    expect(evidence).toMatchObject({
      name: "read",
      status: "completed",
      input_bytes: Buffer.byteLength(serialized),
      input_sha256: createHash("sha256").update(serialized).digest("hex"),
      input: { path: "src/file.ts", symbol: "Thing.method" },
    });
    expect(isValidToolEvidence(evidence)).toBe(true);
    expect(isValidToolEvidence(recorder.record("grep", { query: "x" }, "error", { path: "../bad" }))).toBe(
      true,
    );
    for (let index = recorder.entries.length; index <= MAX_PROVENANCE_TOOL_EVIDENCE; index++)
      recorder.record("grep", { index }, "completed");
    expect(recorder.entries).toHaveLength(MAX_PROVENANCE_TOOL_EVIDENCE);
    expect(recorder.truncated).toBe(true);
  });

  test("tool definitions use schemas, weights, and the shared context", () => {
    const definition: ToolDefinition<{ path: string }, string> = {
      name: "read_file",
      schema: z.object({ path: z.string() }),
      weight: () => 1,
      run: async (input) => input.path,
    };
    expect(definition.schema.parse({ path: "a" })).toEqual({ path: "a" });
    expect(definition.weight({ path: "a" })).toBe(1);
  });

  test("process timeout force-kills a TERM-ignoring child", async () => {
    const root = await mkdtemp(join(tmpdir(), "revu-process-"));
    try {
      const started = Date.now();
      await expect(
        runProcess(["/bin/sh", "-c", "trap '' TERM; exec sleep 10"], {
          cwd: root,
          signal: undefined,
          timeoutMs: 25,
          maxOutputBytes: 1024,
        }),
      ).rejects.toThrow("timed out");
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("process records output termination for a live yes producer", async () => {
    const root = await mkdtemp(join(tmpdir(), "revu-process-"));
    try {
      const result = await runProcess(["/bin/sh", "-c", "exec yes x"], {
        cwd: root,
        signal: undefined,
        timeoutMs: 1_000,
        maxOutputBytes: 16,
      });
      expect(result).toMatchObject({ truncated: true, killedForOutput: true });
      expect(result.stdout.length).toBeGreaterThan(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("process preserves a completed nonzero exit after output truncation", async () => {
    const root = await mkdtemp(join(tmpdir(), "revu-process-"));
    try {
      const result = await runProcess(
        ["/bin/sh", "-c", "(/usr/bin/printf 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx') & exit 23"],
        {
          cwd: root,
          signal: undefined,
          timeoutMs: 1_000,
          maxOutputBytes: 16,
        },
      );
      expect(result).toMatchObject({ exitCode: 23, truncated: true, killedForOutput: false });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
