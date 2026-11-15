import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { declarationId, parseDeclarations } from "../../src/input/declarations.ts";
import { BUDGET_EXHAUSTED, BudgetMeter } from "../../src/tools/budget.ts";
import { EvidenceRecorder } from "../../src/tools/evidence.ts";
import { readFile, readSignatures } from "../../src/tools/read.ts";
import type { ToolContext } from "../../src/tools/types.ts";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "revu-read-"));
  const context = (budget = 10, signal?: AbortSignal): ToolContext => ({
    root,
    budget: new BudgetMeter(budget),
    evidence: new EvidenceRecorder(),
    ignore: [],
    ...(signal ? { signal } : {}),
  });
  return { root, context, dispose: () => rm(root, { recursive: true, force: true }) };
}

describe("bounded file tools", () => {
  test("read_file applies range weights, line caps, and preserves final lines", async () => {
    const setup = await fixture();
    try {
      const source = Array.from({ length: 401 }, (_, index) => `line ${index + 1}`).join("\n");
      await writeFile(join(setup.root, "lines.txt"), source);
      expect(readFile.weight({ path: "lines.txt" })).toBe(3);
      expect(readFile.weight({ path: "lines.txt", start_line: 2, end_line: 3 })).toBe(1);
      expect(readFile.weight({ path: "lines.txt", start_line: 1, end_line: 400 })).toBe(3);
      const whole = await readFile.run({ path: "lines.txt" }, setup.context());
      expect(whole).toMatchObject({
        ok: true,
        start_line: 1,
        end_line: 400,
        truncated: true,
        notice: "Output truncated at 400 lines, 256 KiB, or 2,000 characters per line.",
      });
      if (!whole.ok) throw new Error("expected read result");
      expect(whole.content.split("\n")).toHaveLength(400);
      expect(whole.content.endsWith("line 400")).toBe(true);
      const final = await readFile.run(
        { path: "lines.txt", start_line: 401, end_line: 401 },
        setup.context(),
      );
      expect(final).toMatchObject({ ok: true, content: "line 401", truncated: false });
      expect(() => readFile.schema.parse({ path: "lines.txt", start_line: 2 })).toThrow();
      expect(() => readFile.schema.parse({ path: "lines.txt", start_line: 3, end_line: 2 })).toThrow();
    } finally {
      await setup.dispose();
    }
  });

  test("read_file caps line and total output bytes", async () => {
    const setup = await fixture();
    try {
      await writeFile(join(setup.root, "huge-line.txt"), `${"x".repeat(3_000)}\nvisible`);
      const hugeLine = await readFile.run({ path: "huge-line.txt" }, setup.context());
      expect(hugeLine).toMatchObject({ ok: true, truncated: true });
      if (!hugeLine.ok) throw new Error("expected read result");
      expect(hugeLine.content).toBe(`${"x".repeat(2_000)}\nvisible`);
      await writeFile(join(setup.root, "large-output.txt"), `${"x".repeat(2_000)}\n`.repeat(400));
      const largeOutput = await readFile.run({ path: "large-output.txt" }, setup.context());
      expect(largeOutput).toMatchObject({ ok: true, truncated: true });
      if (!largeOutput.ok) throw new Error("expected read result");
      expect(Buffer.byteLength(largeOutput.content)).toBeLessThanOrEqual(256 * 1024);
    } finally {
      await setup.dispose();
    }
  });

  test("read_file streams long whole and ranged reads without losing an unterminated final line", async () => {
    const setup = await fixture();
    try {
      await writeFile(join(setup.root, "long.txt"), `${"x\n".repeat(600_000)}final`);
      const whole = await readFile.run({ path: "long.txt" }, setup.context());
      expect(whole).toMatchObject({ ok: true, start_line: 1, end_line: 400, truncated: true });
      if (!whole.ok) throw new Error("expected read result");
      expect(whole.content.split("\n")).toHaveLength(400);
      const range = await readFile.run(
        { path: "long.txt", start_line: 500_000, end_line: 500_399 },
        setup.context(),
      );
      expect(range).toMatchObject({ ok: true, start_line: 500_000, end_line: 500_399, truncated: false });
      if (!range.ok) throw new Error("expected range result");
      expect(range.content.split("\n")).toHaveLength(400);
      expect(
        await readFile.run({ path: "long.txt", start_line: 600_002, end_line: 600_002 }, setup.context()),
      ).toEqual({
        ok: false,
        error: "range starts beyond end of file",
      });
      expect(
        await readFile.run({ path: "long.txt", start_line: 600_001, end_line: 600_001 }, setup.context()),
      ).toMatchObject({
        ok: true,
        content: "final",
        truncated: false,
      });
    } finally {
      await setup.dispose();
    }
  });

  test("read_file aborts after opening a stream and read_signatures has a bounded error", async () => {
    const setup = await fixture();
    try {
      const path = join(setup.root, "large.txt");
      await writeFile(path, `${"x".repeat(1_000)}\n`.repeat(2_000));
      let checks = 0;
      const signal = {
        get aborted() {
          return ++checks > 2;
        },
      } as AbortSignal;
      expect(await readFile.run({ path: "large.txt" }, setup.context(3, signal))).toEqual({
        ok: false,
        error: "aborted",
      });
      const handle = await open(path, "r");
      await handle.close();
      expect(await readSignatures.run({ path: "large.txt" }, setup.context())).toEqual({
        ok: false,
        error: "file exceeds signature read limit",
      });
    } finally {
      await setup.dispose();
    }
  });

  test("read_file rejects traversal, ignored paths, and non-files as bounded errors", async () => {
    const setup = await fixture();
    try {
      await writeFile(join(setup.root, "ignored.txt"), "ignored");
      await mkdir(join(setup.root, "directory"));
      expect(await readFile.run({ path: "../secret" }, setup.context())).toEqual({
        ok: false,
        error: "read failed",
      });
      const ignored = setup.context();
      ignored.ignore.push("ignored.txt");
      expect(await readFile.run({ path: "ignored.txt" }, ignored)).toEqual({
        ok: false,
        error: "read failed",
      });
      expect(await readFile.run({ path: "directory" }, setup.context())).toEqual({
        ok: false,
        error: "read failed",
      });
    } finally {
      await setup.dispose();
    }
  });

  test("read_signatures preserves declaration parser surfaces and stable IDs", async () => {
    const setup = await fixture();
    try {
      const source = "export function alpha(value: string) {\n  return value;\n}\nexport const beta = 1;";
      await writeFile(join(setup.root, "surface.ts"), source);
      const result = await readSignatures.run({ path: "surface.ts" }, setup.context());
      const parsed = parseDeclarations("surface.ts", source);
      expect(result).toMatchObject({ ok: true, status: "ok", truncated: false });
      if (!result.ok || parsed.status !== "ok") throw new Error("expected declarations");
      expect(result.declarations).toEqual(parsed.declarations);
      expect(result.declarations.map((item) => item.id)).toEqual([
        declarationId("surface.ts", "function", "alpha"),
        declarationId("surface.ts", "variable", "beta"),
      ]);
      expect(result.declarations.map((item) => item.signature)).toEqual([
        "export function alpha(value: string)",
        "export const beta;",
      ]);
    } finally {
      await setup.dispose();
    }
  });

  test("budget refusal prevents work and accepted calls record compatible evidence", async () => {
    const setup = await fixture();
    try {
      const refused = await readFile.run({ path: "not-present.txt" }, setup.context(0));
      expect(refused).toBe(BUDGET_EXHAUSTED);
      await writeFile(join(setup.root, "file.txt"), "ok");
      const context = setup.context();
      expect(await readFile.run({ path: "file.txt" }, context)).toMatchObject({ ok: true });
      expect(await readSignatures.run({ path: "file.txt" }, context)).toMatchObject({ ok: true });
      expect(context.evidence.entries).toMatchObject([
        { name: "read", status: "completed", input: { path: "file.txt" } },
        { name: "read_signatures", status: "completed", input_omitted: true },
      ]);
    } finally {
      await setup.dispose();
    }
  });

  test("accepted aborted calls return a bounded error and record evidence", async () => {
    const setup = await fixture();
    try {
      await writeFile(join(setup.root, "file.txt"), "ok");
      const controller = new AbortController();
      controller.abort();
      const context = setup.context(3, controller.signal);
      expect(await readFile.run({ path: "file.txt" }, context)).toEqual({ ok: false, error: "aborted" });
      expect(context.evidence.entries).toMatchObject([
        { name: "read", status: "error", input: { path: "file.txt" } },
      ]);
    } finally {
      await setup.dispose();
    }
  });
});
