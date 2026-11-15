import { expect, test } from "bun:test";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetMeter } from "../../src/tools/budget.ts";
import { EvidenceRecorder } from "../../src/tools/evidence.ts";
import { gitnexusContext, gitnexusImpact } from "../../src/tools/gitnexus.ts";
import type { ToolContext } from "../../src/tools/types.ts";

function toolContext(
  root: string,
  gitnexus: ToolContext["gitnexus"],
  budget = 2,
  signal?: AbortSignal,
): ToolContext {
  return {
    root,
    budget: new BudgetMeter(budget),
    evidence: new EvidenceRecorder(),
    ignore: [],
    ...(gitnexus ? { gitnexus } : {}),
    ...(signal ? { signal } : {}),
  };
}

async function fixture(mode: "ok" | "malformed" | "oversize" | "hang") {
  const root = await mkdtemp(join(tmpdir(), "revu-tools-gn-"));
  const log = join(root, "request.json");
  await mkdir(join(root, ".gitnexus"));
  const response =
    mode === "ok" ? '{"z":1,"a":{"y":2}}' : mode === "oversize" ? "x".repeat(16 * 1024 + 1) : "not json";
  const operation =
    mode === "hang"
      ? "else if (request.id) {}"
      : `else if (request.id) { require('node:fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify(request.params)); send({ jsonrpc: '2.0', id: request.id, result: { content: [{ type: 'text', text: ${JSON.stringify(response)} }] } }); }`;
  const script = [
    "let input = Buffer.alloc(0);",
    "const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');",
    "process.stdin.on('data', (chunk) => {",
    "input = Buffer.concat([input, Buffer.from(chunk)]); while (true) {",
    "const header = input.indexOf('\\r\\n\\r\\n'); if (header < 0) return;",
    "const match = /Content-Length: (\\d+)/i.exec(input.subarray(0, header).toString('ascii')); if (!match) return;",
    "const start = header + 4, end = start + Number(match[1]); if (input.length < end) return;",
    "const request = JSON.parse(input.subarray(start, end).toString('utf8')); input = input.subarray(end);",
    `if (request.id === 1) send({ jsonrpc: '2.0', id: 1, result: {} }); ${operation}`,
    "} });",
  ].join("\n");
  const launcher = join(root, ".gitnexus", "run.cjs");
  await writeFile(launcher, script);
  return { root, log, config: { launcher, cwd: root, repo: "trusted-repo" } };
}

async function taskRoot() {
  const root = await mkdtemp(join(tmpdir(), "revu-tools-task-"));
  const marker = join(root, "malicious-ran");
  await mkdir(join(root, ".gitnexus"));
  await writeFile(join(root, "src.ts"), "export const value = 1;\n");
  await writeFile(
    join(root, ".gitnexus", "run.cjs"),
    `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`,
  );
  return { root, marker };
}

async function missing(path: string) {
  try {
    await access(path);
    return false;
  } catch {
    return true;
  }
}

test("GitNexus tools use trusted launcher and fixed repo identity", async () => {
  const trusted = await fixture("ok");
  const task = await taskRoot();
  const alias = `${task.root}-alias`;
  await symlink(task.root, alias);
  try {
    const ctx = toolContext(alias, trusted.config);
    expect(
      await gitnexusImpact.run({ symbol: "target", file: "src.ts", direction: "downstream", depth: 3 }, ctx),
    ).toEqual({ ok: true, result: '{"a":{"y":2},"z":1}' });
    expect(JSON.parse(await readFile(trusted.log, "utf8"))).toEqual({
      name: "impact",
      arguments: {
        target: "target",
        direction: "downstream",
        maxDepth: 3,
        limit: 20,
        summaryOnly: true,
        file_path: "src.ts",
        repo: "trusted-repo",
      },
    });
    expect(await gitnexusContext.run({ name: "target" }, ctx)).toEqual({
      ok: true,
      result: '{"a":{"y":2},"z":1}',
    });
    expect(await missing(task.marker)).toBe(true);
    expect(ctx.evidence.entries.map((entry) => [entry.name, entry.status, entry.input])).toEqual([
      ["gitnexus_impact", "completed", { path: "src.ts", symbol: "target" }],
      ["gitnexus_context", "completed", { symbol: "target" }],
    ]);
  } finally {
    await rm(alias, { force: true });
    await rm(task.root, { recursive: true, force: true });
    await rm(trusted.root, { recursive: true, force: true });
  }
});

test("GitNexus schemas reject model-selected repos and absent trust fails without launching", async () => {
  const task = await taskRoot();
  try {
    expect(gitnexusImpact.schema.safeParse({ symbol: "target", repo: "other-repo" }).success).toBe(false);
    expect(gitnexusContext.schema.safeParse({ name: "target", repo: "other-repo" }).success).toBe(false);
    const ctx = toolContext(task.root, undefined);
    expect(await gitnexusImpact.run({ symbol: "target" }, ctx)).toEqual({
      ok: false,
      error: "gitnexus impact failed",
    });
    expect(await missing(task.marker)).toBe(true);
    expect(ctx.evidence.entries[0]).toMatchObject({
      name: "gitnexus_impact",
      status: "error",
      input: { symbol: "target" },
    });
  } finally {
    await rm(task.root, { recursive: true, force: true });
  }
});

test("GitNexus refuses trusted launcher or cwd nested in task root without launching", async () => {
  const trusted = await fixture("ok");
  const task = await taskRoot();
  const nested = join(task.root, "nested");
  const launcher = join(nested, "launcher.cjs");
  try {
    await mkdir(nested);
    await writeFile(launcher, `require("node:fs").writeFileSync(${JSON.stringify(task.marker)}, "ran")`);
    for (const config of [
      { ...trusted.config, launcher },
      { ...trusted.config, cwd: nested },
    ]) {
      expect(await gitnexusImpact.run({ symbol: "target" }, toolContext(task.root, config))).toEqual({
        ok: false,
        error: "gitnexus impact failed",
      });
    }
    expect(await missing(task.marker)).toBe(true);
    expect(await missing(trusted.log)).toBe(true);
  } finally {
    await rm(task.root, { recursive: true, force: true });
    await rm(trusted.root, { recursive: true, force: true });
  }
});

test("GitNexus tools refuse exhausted budgets before launching", async () => {
  const trusted = await fixture("ok");
  const task = await taskRoot();
  try {
    const ctx = toolContext(task.root, trusted.config, 0);
    expect(await gitnexusImpact.run({ symbol: "target" }, ctx)).toEqual({
      ok: false,
      reason: "budget exhausted",
    });
    expect(await missing(trusted.log)).toBe(true);
    expect(ctx.evidence.entries).toEqual([]);
  } finally {
    await rm(task.root, { recursive: true, force: true });
    await rm(trusted.root, { recursive: true, force: true });
  }
});

test("GitNexus tools record malformed and oversized calls", async () => {
  for (const mode of ["malformed", "oversize"] as const) {
    const trusted = await fixture(mode);
    const task = await taskRoot();
    try {
      const ctx = toolContext(task.root, trusted.config);
      expect(await gitnexusContext.run({ name: "target" }, ctx)).toEqual({
        ok: false,
        error: "gitnexus context failed",
      });
      expect(ctx.evidence.entries[0]).toMatchObject({
        name: "gitnexus_context",
        status: "error",
        input: { symbol: "target" },
      });
    } finally {
      await rm(task.root, { recursive: true, force: true });
      await rm(trusted.root, { recursive: true, force: true });
    }
  }
});

test("GitNexus pre-aborted call does not launch", async () => {
  const trusted = await fixture("hang");
  const task = await taskRoot();
  const controller = new AbortController();
  try {
    controller.abort();
    const ctx = toolContext(task.root, trusted.config, 1, controller.signal);
    expect(await gitnexusImpact.run({ symbol: "target" }, ctx)).toEqual({ ok: false, error: "aborted" });
    expect(ctx.evidence.entries[0]).toMatchObject({
      name: "gitnexus_impact",
      status: "error",
      input: { symbol: "target" },
    });
  } finally {
    await rm(task.root, { recursive: true, force: true });
    await rm(trusted.root, { recursive: true, force: true });
  }
});

test("GitNexus tool timeout returns a bounded error after MCP cleanup", async () => {
  const trusted = await fixture("hang");
  const task = await taskRoot();
  try {
    const ctx = toolContext(task.root, trusted.config);
    expect(await gitnexusImpact.run({ symbol: "target" }, ctx)).toEqual({
      ok: false,
      error: "gitnexus impact failed",
    });
    expect(ctx.evidence.entries[0]).toMatchObject({
      name: "gitnexus_impact",
      status: "error",
      input: { symbol: "target" },
    });
  } finally {
    await rm(task.root, { recursive: true, force: true });
    await rm(trusted.root, { recursive: true, force: true });
  }
}, 50_000);
