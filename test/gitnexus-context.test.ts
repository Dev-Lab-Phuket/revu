import { expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitNexusContextProvider, decodeBounded, withMcpSession } from "../src/context/gitnexus.ts";
import { PROVIDER_READ_CAP_BYTES } from "../src/context/provider.ts";
import { effectiveToolReadBudget } from "../src/input/pack.ts";
import type { ReviewInput } from "../src/types.ts";

async function session<T>(
  opts: Parameters<typeof withMcpSession>[0],
  work: (call: Parameters<Parameters<typeof withMcpSession>[1]>[0]) => Promise<T>,
): Promise<T> {
  try {
    return await withMcpSession(opts, work);
  } catch (error) {
    throw new Error(`MCP session failed: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
}

test("GitNexus session failure retains the underlying exit reason", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-reason-"));
  try {
    const launcher = await fake(dir, "process.exit(42);");
    await expect(
      session(
        { argv: ["node", launcher], cwd: dir, timeoutMs: 3_000, maxOutputBytes: 10_000 },
        async () => undefined,
      ),
    ).rejects.toThrow("MCP session failed: MCP child exited before response (exit code 42)");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const base: ReviewInput = {
  repo: "/tmp",
  cwd: "/tmp",
  mode: "branch",
  base_sha: "a".repeat(40),
  head_sha: "b".repeat(40),
  changed_files: ["src/a.ts"],
  hunks: [],
};

test("GitNexus transport rejects MCP errors, timeouts, and output caps", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-"));
  try {
    for (const response of [
      [{ jsonrpc: "2.0", id: 1, error: { message: "no" } }],
      [
        { jsonrpc: "2.0", id: 1, result: {} },
        { jsonrpc: "2.0", id: 2, error: { message: "no" } },
      ],
      [
        { jsonrpc: "2.0", id: 1, result: {} },
        { jsonrpc: "2.0", id: 2, result: { isError: true } },
      ],
    ])
      expect((await report(dir, response)).status).toBe("unavailable");
    expect(
      (
        await new GitNexusContextProvider({
          launcher: await fake(dir, "setInterval(() => {}, 1000)"),
          timeoutMs: 10,
        }).riskReport({ ...base, repo: dir, cwd: dir })
      ).status,
    ).toBe("unavailable");
    const overflow = await new GitNexusContextProvider({
      launcher: await fake(dir, 'process.stdout.write("x".repeat(100))'),
      maxOutputBytes: 10,
    }).riskReport({ ...base, repo: dir, cwd: dir });
    expect(overflow.status).toBe("unavailable");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("decodeBounded retains the longest valid UTF-8 prefix", () => {
  const cap = PROVIDER_READ_CAP_BYTES;
  const splitCodePoint = Buffer.concat([Buffer.from("a".repeat(cap - 1)), Buffer.from("é")]).subarray(0, cap);
  expect(decodeBounded(splitCodePoint)).toBe("a".repeat(cap - 1));

  expect(decodeBounded(new Uint8Array([0xc3, 0x28, 0x61]))).toBe("");

  const malformedAtLimit = Buffer.concat([
    Buffer.from("b".repeat(cap - 1)),
    Buffer.from([0xff, 0x61]),
  ]).subarray(0, cap);
  expect(decodeBounded(malformedAtLimit)).toBe("b".repeat(cap - 1));
});

test("decodeBounded fast-paths valid bounded input", () => {
  const original = globalThis.TextDecoder;
  let calls = 0;
  class CountingTextDecoder extends original {
    decode(...args: Parameters<TextDecoder["decode"]>): string {
      calls++;
      return super.decode(...args);
    }
  }
  globalThis.TextDecoder = CountingTextDecoder;
  try {
    const bytes = new Uint8Array(PROVIDER_READ_CAP_BYTES);
    expect(decodeBounded(bytes)).toBe("\0".repeat(bytes.length));
    expect(calls).toBe(1);
  } finally {
    globalThis.TextDecoder = original;
  }
});

test("GitNexus session serializes dependent calls in one request-driven process", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-"));
  try {
    const log = join(dir, "ids");
    const value = await withMcpSession(
      { argv: ["node", await server(dir, log)], cwd: dir, timeoutMs: 1_000, maxOutputBytes: 10_000 },
      async (call) => [await call("first", {}), await call("second", {})],
    );
    expect(value).toEqual([{ name: "first" }, { name: "second" }]);
    expect(await readFile(log, "utf8")).toBe("1,2,3");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitNexus children omit Context7 and all Git variables without changing host", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-env-"));
  const previous = process.env.CONTEXT7_API_KEY;
  const previousGitDir = process.env.GIT_DIR;
  const sentinel = "context7-gitnexus-sentinel";
  try {
    const launcher = await mcpServer(
      dir,
      'if (process.env.CONTEXT7_API_KEY) process.exit(41); if (Object.keys(process.env).some((key) => key.startsWith("GIT_"))) process.exit(42); function handle(request) { if (Number.isInteger(request.id)) send({ jsonrpc: "2.0", id: request.id, result: request.id === 1 ? {} : { ok: true } }); }',
    );
    process.env.CONTEXT7_API_KEY = sentinel;
    process.env.GIT_DIR = "/attacker/repo";
    expect(
      await session(
        { argv: ["node", launcher], cwd: dir, timeoutMs: 3_000, maxOutputBytes: 10_000 },
        (call) => call("x", {}),
      ),
    ).toEqual({ ok: true });
    expect(process.env.CONTEXT7_API_KEY).toBe(sentinel);
  } finally {
    if (previous === undefined) Reflect.deleteProperty(process.env, "CONTEXT7_API_KEY");
    else process.env.CONTEXT7_API_KEY = previous;
    if (previousGitDir === undefined) Reflect.deleteProperty(process.env, "GIT_DIR");
    else process.env.GIT_DIR = previousGitDir;
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);

test("GitNexus MCP protocol preserves request sequencing and frame boundaries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-protocol-"));
  try {
    let called = false;
    const initFailure = await mcpServer(
      dir,
      `function handle(request) { if (request.method === "initialize") send({ jsonrpc: "2.0", id: 1, error: { message: "init" } }); }`,
    );
    await expect(
      withMcpSession(
        { argv: ["node", initFailure], cwd: dir, timeoutMs: 3_000, maxOutputBytes: 10_000 },
        async () => {
          called = true;
        },
      ),
    ).rejects.toThrow("MCP error");
    expect(called).toBe(false);

    const sequenced = await mcpServer(
      dir,
      `function handle(request) {
        if (request.method === "initialize") return send({ jsonrpc: "2.0", id: 1, result: {} });
        if (!Number.isInteger(request.id)) return;
        const id = request.id; const name = request.params.name;
        send({ jsonrpc: "2.0", id: id - 1, result: { stale: true } });
        send({ jsonrpc: "2.0", id: id + 1, result: { future: true } });
        send({ jsonrpc: "2.0", id: 99, result: { wrong: true } });
        send({ jsonrpc: "2.0", id, result: { name } });
      }`,
    );
    const sequence = await session(
      { argv: ["node", sequenced], cwd: dir, timeoutMs: 3_000, maxOutputBytes: 10_000 },
      async (call) => [await call("first", {}), await call("second", {})],
    );
    expect(sequence).toEqual([{ name: "first" }, { name: "second" }]);

    for (const result of [{ error: { message: "rpc" } }, { result: { isError: true } }]) {
      const launcher = await mcpServer(
        dir,
        `function handle(request) {
          if (request.method === "initialize") return send({ jsonrpc: "2.0", id: 1, result: {} });
          if (Number.isInteger(request.id)) send({ jsonrpc: "2.0", id: request.id, ${JSON.stringify(result).slice(1, -1)} });
        }`,
      );
      await expect(
        withMcpSession(
          { argv: ["node", launcher], cwd: dir, timeoutMs: 3_000, maxOutputBytes: 10_000 },
          (call) => call("x", {}),
        ),
      ).rejects.toThrow(result.error ? "MCP error" : "MCP outer response isError");
    }

    for (const splitAt of ["header", "body", "utf8"] as const) {
      const split = await mcpServer(
        dir,
        `function handle(request) {
          if (request.method === "initialize") return send({ jsonrpc: "2.0", id: 1, result: {} });
          if (!Number.isInteger(request.id)) return;
          const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { content: [{ type: "text", text: "é" }] } }));
          const packet = Buffer.concat([Buffer.from("Content-Length: " + body.length + "\\r\\n\\r\\n"), body]);
          const headerEnd = packet.indexOf(Buffer.from("\\r\\n\\r\\n")) + 4;
          const cut = ${JSON.stringify(splitAt)} === "header" ? 7 : ${JSON.stringify(splitAt)} === "body" ? headerEnd + 8 : packet.indexOf(Buffer.from("é")) + 1;
          process.stdout.write(packet.subarray(0, cut));
          setTimeout(() => process.stdout.write(packet.subarray(cut)), 2);
        }`,
      );
      const value = await session(
        { argv: ["node", split], cwd: dir, timeoutMs: 3_000, maxOutputBytes: 10_000 },
        (call) => call("x", {}),
      );
      expect(value).toEqual({ content: [{ type: "text", text: "é" }] });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);

test("GitNexus MCP observes child exits without losing buffered responses", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-exit-"));
  try {
    const responseBeforeExit = await mcpServer(
      dir,
      `function handle(request) {
        if (request.method === "initialize") return send({ jsonrpc: "2.0", id: 1, result: {} });
        if (Number.isInteger(request.id)) {
          process.stdout.write(
            JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { ok: true } }) + "\\n",
            () => process.exit(3),
          );
        }
      }`,
    );
    await expect(
      session(
        { argv: ["node", responseBeforeExit], cwd: dir, timeoutMs: 3_000, maxOutputBytes: 10_000 },
        (call) => call("x", {}),
      ),
    ).resolves.toEqual({ ok: true });

    const noResponse = await fake(dir, "process.exit(7);");
    const started = Date.now();
    await expect(
      withMcpSession(
        { argv: ["node", noResponse], cwd: dir, timeoutMs: 1_000, maxOutputBytes: 10_000 },
        async () => undefined,
      ),
    ).rejects.toThrow("MCP child exited before response (exit code 7)");
    expect(Date.now() - started).toBeLessThan(500);

    const hanging = await fake(dir, "setInterval(() => {}, 1000);");
    await expect(
      withMcpSession(
        { argv: ["node", hanging], cwd: dir, timeoutMs: 10, maxOutputBytes: 10_000 },
        async () => undefined,
      ),
    ).rejects.toThrow("MCP deadline exceeded");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);
test("GitNexus teardown tolerates observed EPERM only after affirmative group absence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-cleanup-observation-"));
  try {
    const launcher = await mcpServer(
      dir,
      `function handle(request) {
  if (request.method === "initialize") return send({ jsonrpc: "2.0", id: 1, result: {} });
  if (Number.isInteger(request.id)) send({ jsonrpc: "2.0", id: request.id, result: {} });
}`,
    );
    const diagnostics: string[] = [];
    let probes = 0;
    const value = await withMcpSession(
      {
        argv: ["node", launcher],
        cwd: dir,
        timeoutMs: 1_000,
        maxOutputBytes: 10_000,
        cleanupObserver: (detail) => diagnostics.push(detail),
        groupProbe: () => {
          const error = Object.assign(new Error("blocked"), { code: probes++ ? "ESRCH" : "EPERM" });
          throw error;
        },
      },
      async (call) => {
        await call("x", {});
        return "callback";
      },
    );
    expect(value).toBe("callback");
    expect(
      diagnostics.some((detail) =>
        /phase=term-grace operation=probe signal=none pid=\d+ pgid=\d+ target=-\d+ code=EPERM/.test(detail),
      ),
    ).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitNexus teardown rejects persistent EPERM group probes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-cleanup-eperm-"));
  try {
    const launcher = await mcpServer(
      dir,
      `function handle(request) {
  if (request.method === "initialize") return send({ jsonrpc: "2.0", id: 1, result: {} });
  if (Number.isInteger(request.id)) send({ jsonrpc: "2.0", id: request.id, result: {} });
}`,
    );
    await expect(
      withMcpSession(
        {
          argv: ["node", launcher],
          cwd: dir,
          timeoutMs: 1_000,
          maxOutputBytes: 10_000,
          groupProbe: () => {
            throw Object.assign(new Error("blocked"), { code: "EPERM" });
          },
        },
        (call) => call("x", {}),
      ),
    ).rejects.toThrow(/phase=term-grace operation=probe signal=none pid=\d+ pgid=\d+ target=-\d+ code=EPERM/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitNexus MCP session enforces global budgets and primary errors", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-budget-"));
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const delayed = await mcpServer(
      dir,
      `function handle(request) {
        if (request.method === "initialize") return send({ jsonrpc: "2.0", id: 1, result: {} });
        if (Number.isInteger(request.id)) setTimeout(() => send({ jsonrpc: "2.0", id: request.id, result: {} }), 70);
      }`,
    );
    await expect(
      withMcpSession(
        { argv: ["node", delayed], cwd: dir, timeoutMs: 110, maxOutputBytes: 10_000 },
        async (call) => [await call("first", {}), await call("second", {})],
      ),
    ).rejects.toThrow("MCP deadline exceeded");

    const callbackDelay = await mcpServer(
      dir,
      `function handle(request) { if (request.method === "initialize") send({ jsonrpc: "2.0", id: 1, result: {} }); }`,
    );
    await expect(
      withMcpSession(
        { argv: ["node", callbackDelay], cwd: dir, timeoutMs: 50, maxOutputBytes: 10_000 },
        async () => Bun.sleep(100),
      ),
    ).rejects.toThrow("MCP deadline exceeded");

    const calls = join(dir, "late-calls");
    const lateCallback = await mcpServer(
      dir,
      `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(calls)}, "");
function handle(request) {
  if (request.method === "initialize") return send({ jsonrpc: "2.0", id: 1, result: {} });
  if (request.params?.name) fs.appendFileSync(${JSON.stringify(calls)}, request.params.name);
}`,
    );
    let lateCall: ((name: string, args: Record<string, unknown>) => Promise<unknown>) | undefined;
    let started!: () => void;
    const callbackReady = new Promise<void>((resolve) => {
      started = resolve;
    });
    const session = withMcpSession(
      { argv: ["node", lateCallback], cwd: dir, timeoutMs: 3_000, maxOutputBytes: 10_000 },
      async (call) => {
        lateCall = call;
        started();
        await new Promise<void>(() => {});
      },
    );
    await callbackReady;
    await expect(session).rejects.toThrow("MCP deadline exceeded");
    if (!lateCall) throw new Error("expected late MCP call");
    await expect(lateCall("late", {})).rejects.toThrow("MCP session closed");
    expect(await readFile(calls, "utf8")).toBe("");

    const aggregate = await mcpServer(
      dir,
      `process.stdout.write("x".repeat(8)); process.stderr.write("y".repeat(8)); function handle() {}`,
    );
    await expect(
      withMcpSession({ argv: ["node", aggregate], cwd: dir, timeoutMs: 3_000, maxOutputBytes: 10 }, () =>
        Promise.resolve(),
      ),
    ).rejects.toThrow("process output exceeded limit");

    const lateOverflow = await mcpServer(
      dir,
      `function handle(request) {
        if (request.method === "initialize") return send({ jsonrpc: "2.0", id: 1, result: {} });
        if (Number.isInteger(request.id)) { send({ jsonrpc: "2.0", id: request.id, result: {} }); setTimeout(() => process.stderr.write("x".repeat(512)), 5); }
      }`,
    );
    await expect(
      withMcpSession(
        { argv: ["node", lateOverflow], cwd: dir, timeoutMs: 3_000, maxOutputBytes: 300 },
        async (call) => {
          await call("x", {});
          await Bun.sleep(20);
        },
      ),
    ).rejects.toThrow("process output exceeded limit");

    const lateStdoutOverflow = await mcpServer(
      dir,
      `function handle(request) {
        if (request.method === "initialize") return send({ jsonrpc: "2.0", id: 1, result: {} });
        if (Number.isInteger(request.id)) { send({ jsonrpc: "2.0", id: request.id, result: {} }); setTimeout(() => process.stdout.write("x".repeat(512)), 5); }
      }`,
    );
    await expect(
      withMcpSession(
        { argv: ["node", lateStdoutOverflow], cwd: dir, timeoutMs: 3_000, maxOutputBytes: 300 },
        async (call) => {
          await call("x", {});
          await Bun.sleep(20);
        },
      ),
    ).rejects.toThrow("process output exceeded limit");

    const callbackPrimary = await mcpServer(
      dir,
      `function handle(request) {
        if (request.method === "initialize") return send({ jsonrpc: "2.0", id: 1, result: {} });
        if (Number.isInteger(request.id)) { process.on("SIGTERM", () => {}); send({ jsonrpc: "2.0", id: request.id, result: {} }); setTimeout(() => process.stderr.write("x".repeat(512)), 50); }
      }`,
    );
    const callbackStarted = Date.now();
    await expect(
      withMcpSession(
        { argv: ["node", callbackPrimary], cwd: dir, timeoutMs: 3_000, maxOutputBytes: 300 },
        async (call) => {
          await call("x", {});
          throw new Error("callback primary");
        },
      ),
    ).rejects.toThrow("callback primary");
    expect(Date.now() - callbackStarted).toBeLessThan(1_000);
    await Bun.sleep(20);
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);

test("GitNexus MCP cleanup kills TERM-ignoring descendants after launcher exit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-cleanup-"));
  try {
    for (const pipes of ["retained", "closed"] as const) {
      const pid = join(dir, `${pipes}.pid`);
      const group = join(dir, `${pipes}.group`);
      const ready = join(dir, `${pipes}.ready`);
      const leaderExited = join(dir, `${pipes}.leader-exited`);
      let passed = false;
      try {
        const token = crypto.randomUUID();
        const launcher = await mcpServer(
          dir,
          `const fs = require("node:fs");
const child = require("node:child_process").spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: ${JSON.stringify(pipes === "retained" ? ["ignore", "inherit", "inherit"] : "ignore")} });
fs.writeFileSync(${JSON.stringify(pid)}, String(child.pid));
fs.writeFileSync(${JSON.stringify(group)}, String(process.pid));
fs.writeFileSync(${JSON.stringify(ready)}, ${JSON.stringify(token)});
// Cleanup may send TERM as soon as the response arrives; finish the requested exit and its marker write.
process.on("SIGTERM", () => {});
process.on("exit", () => fs.writeFileSync(${JSON.stringify(leaderExited)}, ${JSON.stringify(token)}));
function handle(request) {
  if (request.method === "initialize") return send({ jsonrpc: "2.0", id: 1, result: {} });
  if (Number.isInteger(request.id)) { send({ jsonrpc: "2.0", id: request.id, result: {} }); process.exit(0); }
}`,
        );
        await expect(
          withMcpSession(
            { argv: ["node", launcher], cwd: dir, timeoutMs: 1_000, maxOutputBytes: 10_000 },
            (call) => call("x", {}),
          ),
        ).resolves.toEqual({});
        expect(await readFile(ready, "utf8")).toBe(token);
        expect(await readFile(leaderExited, "utf8")).toBe(token);
        await descendantExited(pid);
        await ownedGroupExited(group);
        passed = true;
      } finally {
        if (!passed) {
          await terminateDescendant(pid);
          await terminateOwnedGroup(group);
        }
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitNexus risk report validates sequential repository provenance", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-"));
  try {
    const cases: [ReviewInput, Record<string, string>][] = [
      [{ ...base, repo: dir, cwd: dir, mode: "staged" }, { scope: "staged" }],
      [
        { ...base, repo: dir, cwd: dir, mode: "branch" },
        { scope: "compare", base_ref: base.base_sha, repo: dir, worktree: dir },
      ],
    ];
    for (const [input, args] of cases) {
      const testInput = await gitInput(dir, input);
      const log = join(dir, crypto.randomUUID());
      const result = await new GitNexusContextProvider({
        launcher: await riskServer(dir, log, testInput.head_sha),
      }).riskReport(testInput);
      expectRiskStatus(result, "ok");
      expect(result.entries[0]?.fan_in).toBe(0);
      expect(result.notes).toContain("GitNexus impact: attempted=1 completed=1 degraded=0");
      expect(JSON.parse(await readFile(log, "utf8"))).toEqual(
        expect.arrayContaining([
          { name: "list_repos", args: { limit: 200, offset: 0 } },
          {
            name: "detect_changes",
            args: testInput.mode === "staged" ? args : { ...args, base_ref: testInput.base_sha },
          },
          expect.objectContaining({ name: "impact" }),
        ]),
      );
    }

    const testInput = await gitInput(dir);
    const log = join(dir, crypto.randomUUID());
    const mismatch = await new GitNexusContextProvider({
      launcher: await riskServer(dir, log, "c".repeat(40)),
    }).riskReport(testInput);
    expectRiskStatus(mismatch, "partial");
    expect(mismatch.notes).toContain("GitNexus index does not match review head");
    expect(mismatch.notes?.every((note) => note.length <= 800)).toBe(true);
    expect(mismatch.entries[0]?.fan_in).toBe(-1);
    expect(mismatch.notes).toContain("GitNexus impact: attempted=0 completed=0 degraded=1");
    expect(
      JSON.parse(await readFile(log, "utf8")).filter((call: { name: string }) => call.name === "impact"),
    ).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitNexus primary enrichment stops before the session deadline margin", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-deadline-"));
  try {
    const input = await gitInput(dir);
    const log = join(dir, "calls");
    const result = await new GitNexusContextProvider({
      launcher: await riskServer(dir, log, input.head_sha),
      timeoutMs: 4_999,
    }).riskReport(input);
    expectRiskStatus(result, "partial");
    expect(result.entries[0]?.fan_in).toBe(-1);
    expect(result.notes).toContain("GitNexus impact: attempted=0 completed=0 degraded=1");
    expect(result.notes).toContain("GitNexus impact: skipped=1 (session deadline)");
    expect(
      JSON.parse(await readFile(log, "utf8")).filter((call: { name: string }) => call.name === "impact"),
    ).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitNexus reuses explicit depth-one caller locations", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-callers-"));
  try {
    const input = await gitInput(dir);
    const provider = new GitNexusContextProvider({
      launcher: await riskServer(dir, join(dir, "calls"), input.head_sha, undefined, [
        {
          target: { name: "fn", filePath: "src/a.ts", type: "function" },
          risk: "LOW",
          epistemic: "exact",
          summary: { direct: 1 },
          byDepthCounts: { 1: 1 },
          affected_processes: [],
          byDepth: { 1: [{ filePath: "src/caller.ts", line: 7, excerpt: "7: fn()" }] },
        },
      ]),
    });
    await provider.riskReport(input);
    await expect(
      provider.callerEvidence(input, ["src/a.ts"], { maxSymbols: 12, maxSitesPerSymbol: 3, maxBytes: 1024 }),
    ).resolves.toEqual({
      status: "ok",
      symbols: [
        {
          file: "src/a.ts",
          symbol: "fn",
          sites: [{ file: "src/caller.ts", line: 7, excerpt: "7: fn()" }],
          truncated: false,
          missing: false,
        },
      ],
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitNexus cached evidence ignores an empty requested-symbol list", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-callers-"));
  try {
    const input = { ...(await gitInput(dir)), caller_symbols: [] };
    const provider = new GitNexusContextProvider({
      launcher: await riskServer(dir, join(dir, "empty-requested-calls"), input.head_sha, undefined, [
        {
          target: { name: "fn", filePath: "src/a.ts", type: "function" },
          risk: "LOW",
          epistemic: "exact",
          summary: { direct: 1 },
          byDepthCounts: { 1: 1 },
          affected_processes: [],
          byDepth: { 1: [{ filePath: "src/caller.ts", line: 7, excerpt: "7: fn()" }] },
        },
      ]),
    });
    const rg = join(dir, "rg");
    const calls = join(dir, "rg-calls");
    await writeFile(calls, "");
    await writeFile(rg, `#!/bin/sh\nprintf x >> ${JSON.stringify(calls)}\nexit 1\n`);
    await chmod(rg, 0o755);
    const previousPath = process.env.PATH;
    process.env.PATH = `${dir}:${previousPath ?? ""}`;
    try {
      await provider.riskReport(input);
      await expect(
        provider.callerEvidence(input, ["src/a.ts"], {
          maxSymbols: 12,
          maxSitesPerSymbol: 3,
          maxBytes: 1024,
        }),
      ).resolves.toEqual({
        status: "ok",
        symbols: [
          {
            file: "src/a.ts",
            symbol: "fn",
            sites: [{ file: "src/caller.ts", line: 7, excerpt: "7: fn()" }],
            truncated: false,
            missing: false,
          },
        ],
      });
      expect(await readFile(calls, "utf8")).toBe("");
    } finally {
      if (previousPath === undefined) Reflect.deleteProperty(process.env, "PATH");
      else process.env.PATH = previousPath;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitNexus cached evidence filters requested symbols before partial accounting", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-callers-"));
  try {
    const input = {
      ...(await gitInput(dir)),
      caller_symbols: [{ file: "src/a.ts", symbol: "wanted" }],
    };
    const provider = new GitNexusContextProvider({
      launcher: await riskServer(
        dir,
        join(dir, "filtered-calls"),
        input.head_sha,
        {
          changed_symbols: [
            { file: "src/a.ts", name: "wanted", kind: "function", line: 1 },
            { file: "src/a.ts", name: "unrelated", kind: "function", line: 2 },
          ],
        },
        [
          {
            target: { name: "wanted", filePath: "src/a.ts", type: "function" },
            risk: "LOW",
            epistemic: "exact",
            summary: { direct: 1 },
            byDepthCounts: { 1: 1 },
            affected_processes: [],
            byDepth: { 1: [{ filePath: "src/caller.ts", line: 7, excerpt: "7: wanted()" }] },
          },
          {
            target: { name: "unrelated", filePath: "src/a.ts", type: "function" },
            risk: "LOW",
            epistemic: "exact",
            summary: { direct: 1 },
            byDepthCounts: { 1: 1 },
            affected_processes: [],
            byDepth: { 1: [] },
          },
        ],
      ),
    });
    await provider.riskReport(input);
    await expect(
      provider.callerEvidence(input, ["src/a.ts"], { maxSymbols: 12, maxSitesPerSymbol: 3, maxBytes: 1024 }),
    ).resolves.toEqual({
      status: "ok",
      symbols: [
        {
          file: "src/a.ts",
          symbol: "wanted",
          sites: [{ file: "src/caller.ts", line: 7, excerpt: "7: wanted()" }],
          truncated: false,
          missing: false,
        },
      ],
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const requested of [false, true]) {
  test(`GitNexus partial discovery reconciles undiscovered exports (requested=${requested})`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-gn-partial-callers-"));
    try {
      const input = await gitInput(dir, {
        ...base,
        hunks: [
          {
            file: "src/a.ts",
            text: "@@ -0,0 +1,2 @@\n+export function A() {}\n+export function B() {}",
            new_start: 1,
            new_lines: 2,
            added_lines: [1, 2],
          },
        ],
      });
      const log = join(dir, "calls");
      const provider = new GitNexusContextProvider({
        launcher: await riskServer(
          dir,
          log,
          input.head_sha,
          {
            partial: true,
            changed_symbols: [{ file: "src/a.ts", name: "A", kind: "function", line: 1 }],
          },
          [
            {
              target: { name: "A", filePath: "src/a.ts", type: "function" },
              risk: "LOW",
              epistemic: "exact",
              summary: { direct: 1 },
              byDepthCounts: { 1: 1 },
              affected_processes: [],
              byDepth: { 1: [{ filePath: "src/caller.ts", line: 7, excerpt: "7: A()" }] },
            },
          ],
        ),
      });
      const risk = await provider.riskReport(input);
      expect(risk.status).toBe("partial");
      expect(risk.entries[0]?.fan_in).toBe(1);
      expect(
        JSON.parse(await readFile(log, "utf8")).filter((call: { name: string }) => call.name === "impact"),
      ).toHaveLength(1);
      const evidence = await provider.callerEvidence(
        {
          ...input,
          ...(requested
            ? {
                caller_symbols: [
                  { file: "src/a.ts", symbol: "A", line: 1 },
                  { file: "src/a.ts", symbol: "B", line: 2 },
                ],
              }
            : {}),
        },
        ["src/a.ts"],
        { maxSymbols: 12, maxSitesPerSymbol: 3, maxBytes: 1024 },
      );
      expect(evidence.status).toBe("partial");
      expect(evidence.symbols).toMatchObject([
        { symbol: "A", truncated: true, missing: false, sites: [{ excerpt: "7: A()" }] },
        { symbol: "B", truncated: true, missing: true },
      ]);
      const chunk = {
        ...input,
        chunk: { id: "a", index: 0, total: 1, files: ["src/a.ts"], other_files: [] },
        caller_evidence: evidence,
      };
      expect(effectiveToolReadBudget(input, { chunk, reviewer: "correctness", evidenceReadBudget: 10 })).toBe(
        40,
      );
      const onlyMissing = await provider.callerEvidence(
        {
          ...input,
          caller_symbols: [{ file: "src/a.ts", symbol: "B", line: 2 }],
        } as ReviewInput,
        ["src/a.ts"],
        { maxSymbols: 12, maxSitesPerSymbol: 3, maxBytes: 1024 },
      );
      expect(onlyMissing.status).toBe("partial");
      expect(onlyMissing.symbols).toMatchObject([{ symbol: "B", truncated: true, missing: true }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("GitNexus incomplete depth-one locations stay partial", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-callers-"));
  try {
    const input = await gitInput(dir);
    const provider = new GitNexusContextProvider({
      launcher: await riskServer(dir, join(dir, "incomplete-calls"), input.head_sha, undefined, [
        {
          target: { name: "fn", filePath: "src/a.ts", type: "function" },
          risk: "LOW",
          epistemic: "exact",
          summary: { direct: 2 },
          byDepthCounts: { 1: 2 },
          affected_processes: [],
          byDepth: {
            1: [
              { filePath: "src/caller.ts", line: 7, excerpt: "7: fn()" },
              { filePath: "src/other.ts", line: 9 },
            ],
          },
        },
      ]),
    });
    expectRiskStatus(await provider.riskReport(input), "partial");
    const evidence = await provider.callerEvidence(input, ["src/a.ts"], {
      maxSymbols: 12,
      maxSitesPerSymbol: 3,
      maxBytes: 1024,
    });
    const chunk = {
      ...input,
      chunk: { id: "a", index: 0, total: 1, files: ["src/a.ts"], other_files: [] },
      caller_evidence: evidence,
    };
    expect(evidence).toEqual({
      status: "partial",
      symbols: [
        {
          file: "src/a.ts",
          symbol: "fn",
          sites: [{ file: "src/caller.ts", line: 7, excerpt: "7: fn()" }],
          truncated: true,
          missing: false,
          note: "depth-1 caller locations incomplete",
        },
      ],
    });
    expect(effectiveToolReadBudget(input, { chunk, reviewer: "correctness", evidenceReadBudget: 10 })).toBe(
      40,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitNexus cached evidence stays partial for removed exports", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-callers-"));
  try {
    const input = await gitInput(dir, {
      ...base,
      hunks: [
        {
          file: "src/a.ts",
          text: "@@ -1 +0,0 @@\n-export function foo() {}",
          new_start: 1,
          new_lines: 0,
          added_lines: [],
        },
      ],
    });
    const provider = new GitNexusContextProvider({
      launcher: await riskServer(
        dir,
        join(dir, "removed-export"),
        input.head_sha,
        { changed_symbols: [{ file: "src/a.ts", name: "bar", kind: "function", line: 1 }] },
        [
          {
            target: { name: "bar", filePath: "src/a.ts", type: "function" },
            risk: "LOW",
            epistemic: "exact",
            summary: { direct: 1 },
            byDepthCounts: { 1: 1 },
            affected_processes: [],
            byDepth: { 1: [{ filePath: "src/caller.ts", line: 7, excerpt: "7: bar()" }] },
          },
        ],
      ),
    });
    await provider.riskReport(input);
    const evidence = await provider.callerEvidence(input, ["src/a.ts"], {
      maxSymbols: 12,
      maxSitesPerSymbol: 3,
      maxBytes: 1024,
    });
    const chunk = {
      ...input,
      chunk: { id: "a", index: 0, total: 1, files: ["src/a.ts"], other_files: [] },
      caller_evidence: evidence,
    };
    expect(evidence).toEqual({
      status: "partial",
      symbols: [
        {
          file: "src/a.ts",
          symbol: "bar",
          sites: [{ file: "src/caller.ts", line: 7, excerpt: "7: bar()" }],
          truncated: true,
          missing: false,
        },
      ],
    });
    expect(effectiveToolReadBudget(input, { chunk, reviewer: "correctness", evidenceReadBudget: 10 })).toBe(
      40,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitNexus inexact impact evidence falls back as missing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-callers-"));
  try {
    const input = await gitInput(dir, {
      ...base,
      hunks: [
        {
          file: "src/a.ts",
          text: "@@ -1 +1 @@\n+export function bar() {}",
          new_start: 1,
          new_lines: 1,
          added_lines: [1],
        },
      ],
    });
    const provider = new GitNexusContextProvider({
      launcher: await riskServer(
        dir,
        join(dir, "truncated-impact"),
        input.head_sha,
        { changed_symbols: [{ file: "src/a.ts", name: "bar", kind: "function", line: 1 }] },
        [
          {
            target: { name: "bar", filePath: "src/a.ts", type: "function" },
            risk: "LOW",
            epistemic: "exact",
            truncated: true,
            summary: { direct: 1 },
            byDepthCounts: { 1: 1 },
            affected_processes: [],
            byDepth: { 1: [{ filePath: "src/caller.ts", line: 7, excerpt: "7: bar()" }] },
          },
        ],
      ),
    });
    await provider.riskReport(input);
    const evidence = await provider.callerEvidence(input, ["src/a.ts"], {
      maxSymbols: 12,
      maxSitesPerSymbol: 3,
      maxBytes: 1024,
    });
    const chunk = {
      ...input,
      chunk: { id: "a", index: 0, total: 1, files: ["src/a.ts"], other_files: [] },
      caller_evidence: evidence,
    };
    expect(evidence).toEqual({
      status: "partial",
      symbols: [
        {
          file: "src/a.ts",
          symbol: "bar",
          sites: [],
          truncated: true,
          missing: true,
          note: "impact inexact",
        },
      ],
    });
    expect(effectiveToolReadBudget(input, { chunk, reviewer: "correctness", evidenceReadBudget: 10 })).toBe(
      40,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitNexus cached evidence stays partial for added default exports", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-callers-"));
  try {
    const input = await gitInput(dir, {
      ...base,
      hunks: [
        {
          file: "src/a.ts",
          text: "@@ -1 +1 @@\n+export default bar",
          new_start: 1,
          new_lines: 1,
          added_lines: [1],
        },
      ],
    });
    const provider = new GitNexusContextProvider({
      launcher: await riskServer(
        dir,
        join(dir, "default-export"),
        input.head_sha,
        { changed_symbols: [{ file: "src/a.ts", name: "bar", kind: "function", line: 1 }] },
        [
          {
            target: { name: "bar", filePath: "src/a.ts", type: "function" },
            risk: "LOW",
            epistemic: "exact",
            summary: { direct: 1 },
            byDepthCounts: { 1: 1 },
            affected_processes: [],
            byDepth: { 1: [{ filePath: "src/caller.ts", line: 7, excerpt: "7: bar()" }] },
          },
        ],
      ),
    });
    await provider.riskReport(input);
    const evidence = await provider.callerEvidence(input, ["src/a.ts"], {
      maxSymbols: 12,
      maxSitesPerSymbol: 3,
      maxBytes: 1024,
    });
    expect(evidence).toMatchObject({
      status: "partial",
      symbols: [{ symbol: "bar", truncated: true, missing: false }],
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitNexus fills missing depth-one locations through partial git fallback", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-callers-"));
  try {
    const input = await gitInput(dir, {
      ...base,
      changed_files: ["a.ts"],
      hunks: [
        {
          file: "a.ts",
          text: "@@ -1 +1 @@\n+export function fn() {}",
          new_start: 1,
          new_lines: 1,
          added_lines: [1],
        },
      ],
    });
    await writeFile(join(dir, "a.ts"), "export function fn() {}\n");
    await writeFile(join(dir, "caller.ts"), "fn();\n");
    await Bun.$`git -C ${dir} add a.ts caller.ts`;
    await Bun.$`git -C ${dir} -c user.name=revu -c user.email=revu@example.invalid commit -qm callers`;
    input.head_sha = (await Bun.$`git -C ${dir} rev-parse HEAD`.text()).trim();
    const provider = new GitNexusContextProvider({
      launcher: await riskServer(
        dir,
        join(dir, "missing-calls"),
        input.head_sha,
        { changed_symbols: [{ file: "a.ts", name: "fn", kind: "function", line: 1 }] },
        [
          {
            target: { name: "fn", filePath: "a.ts", type: "function" },
            risk: "LOW",
            epistemic: "exact",
            summary: { direct: 0 },
            byDepthCounts: { 1: 0 },
            affected_processes: [],
          },
        ],
      ),
    });
    const rg = join(dir, "rg");
    const calls = join(dir, "rg-calls");
    await writeFile(rg, `#!/bin/sh\nprintf x >> ${JSON.stringify(calls)}\nexit 1\n`);
    await chmod(rg, 0o755);
    const previousPath = process.env.PATH;
    process.env.PATH = `${dir}:${previousPath ?? ""}`;
    try {
      expect(
        (
          await provider.callerEvidence(input, ["a.ts"], {
            maxSymbols: 12,
            maxSitesPerSymbol: 3,
            maxBytes: 1024,
          })
        ).status,
      ).toBe("ok");
      await provider.riskReport(input);
      await expect(
        provider.callerEvidence(input, ["a.ts"], { maxSymbols: 12, maxSitesPerSymbol: 3, maxBytes: 1024 }),
      ).resolves.toEqual({
        status: "partial",
        symbols: [
          {
            file: "a.ts",
            symbol: "fn",
            sites: [{ file: "caller.ts", line: 1, excerpt: "1: fn();\n2: " }],
            truncated: true,
            missing: false,
            note: "GitNexus locations unavailable; git fallback",
          },
        ],
      });
      await provider.callerEvidence(input, ["a.ts"], {
        maxSymbols: 12,
        maxSitesPerSymbol: 3,
        maxBytes: 1024,
      });
      expect(await readFile(calls, "utf8")).toBe("x");
    } finally {
      if (previousPath === undefined) Reflect.deleteProperty(process.env, "PATH");
      else process.env.PATH = previousPath;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitNexus discovery scopes, normalizes, and preserves unknown evidence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-"));
  try {
    const result = await discovered(
      dir,
      {
        changed_symbols: [
          { filePath: "src\\a.ts", symbol: "inside", type: "function", location: { line: 2 } },
          { file: "src/out.ts", name: "outside", kind: "function", line: 1 },
        ],
      },
      base,
      [
        {
          target: { name: "inside", filePath: "src/a.ts", type: "function" },
          risk: "LOW",
          epistemic: "exact",
          summary: { direct: 1 },
          byDepthCounts: { 1: 1 },
          affected_processes: [],
          byDepth: { 1: [{ filePath: "src/caller.ts", line: 7, excerpt: "7: inside()" }] },
        },
      ],
    );
    expectRiskStatus(result, "partial");
    expect(result.entries).toEqual([
      { file: "src/a.ts", symbol: "inside", fan_in: 1, flows: [], has_test: "unknown", priority: "low" },
    ]);
    expect(result.notes?.join(" ")).toContain("GitNexus impact: attempted=1 completed=1 degraded=0");
    expect(result.notes?.join(" ")).toContain("ignored-out-of-scope=1");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitNexus discovery deduplicates identities and deterministically preserves same names", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-"));
  try {
    const result = await discovered(
      dir,
      {
        changed_symbols: [
          { uid: "u", file: "src/z.ts", name: "later", kind: "function", line: 2 },
          { uid: "u", file: "src/a.ts", name: "first", kind: "function", line: 1 },
          { file: "src/a.ts", name: "same", kind: "function", line: 3 },
          { file: "src/a.ts", name: "same", kind: "function", line: 3 },
          { file: "src/a.ts", name: "same", kind: "function", line: 4 },
        ],
      },
      { ...base, changed_files: ["src/a.ts", "src/z.ts"] },
    );
    expect(result.entries.map((entry) => [entry.file, entry.symbol])).toEqual([
      ["src/a.ts", "first"],
      ["src/a.ts", "same"],
      ["src/a.ts", "same"],
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitNexus discovery records malformed, uncovered, bounded, and incomplete results", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-"));
  try {
    const symbols = Array.from({ length: 34 }, (_, line) => ({
      file: "src/a.ts",
      name: `f${line}`,
      kind: "function",
      line: line + 1,
    }));
    const result = await discovered(
      dir,
      {
        changed_symbols: [
          ...symbols,
          { file: "../escape.ts", name: "bad", kind: "function", line: 1 },
          { file: "src/a.ts", name: "missing", line: 1 },
        ],
        partial: true,
        truncated: true,
      },
      { ...base, changed_files: ["src/a.ts", "src/b.ts"] },
    );
    expectRiskStatus(result, "partial");
    expect(result.entries).toHaveLength(32);
    expect(result.notes).toEqual(
      expect.arrayContaining(["GitNexus result partial", "GitNexus result truncated"]),
    );
    expect(result.notes?.join(" ")).toContain("omitted=2");
    expect(result.notes?.join(" ")).toContain("malformed=2");
    expect(result.notes?.join(" ")).toContain("uncovered=src/b.ts");
    expect(result.notes).toContain("GitNexus impact: attempted=32 completed=32 degraded=0");
    expect(result.entries.every((entry) => entry.fan_in === 0)).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitNexus paginates repository provenance", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-pages-"));
  try {
    const input = await gitInput(dir);
    const page = (repositories: unknown[], pagination: Record<string, unknown>) => ({
      repositories,
      pagination,
    });
    const log = join(dir, "calls");
    const paged = await new GitNexusContextProvider({
      launcher: await pagedRiskServer(dir, log, [
        page([], { hasMore: true, nextOffset: 200 }),
        page([{ path: dir, lastCommit: input.head_sha }], { hasMore: false }),
      ]),
    }).riskReport(input);
    expectRiskStatus(paged, "ok");
    expect(
      JSON.parse(await readFile(log, "utf8")).filter((call: { name: string }) => call.name === "list_repos"),
    ).toEqual([
      { name: "list_repos", args: { limit: 200, offset: 0 } },
      { name: "list_repos", args: { limit: 200, offset: 200 } },
    ]);

    const duplicate = await new GitNexusContextProvider({
      launcher: await pagedRiskServer(dir, join(dir, "duplicate"), [
        page([{ path: dir, lastCommit: input.head_sha }], { hasMore: true, nextOffset: 200 }),
        page([{ path: dir, lastCommit: input.head_sha }], { hasMore: false }),
      ]),
    }).riskReport(input);
    expectRiskStatus(duplicate, "partial");

    const invalid = await new GitNexusContextProvider({
      launcher: await pagedRiskServer(dir, join(dir, "invalid"), [
        page([], { hasMore: true, nextOffset: 0 }),
      ]),
    }).riskReport(input);
    expectRiskStatus(invalid, "unavailable");

    const missingHasMore = await new GitNexusContextProvider({
      launcher: await pagedRiskServer(dir, join(dir, "missing-has-more"), [page([], { nextOffset: 200 })]),
    }).riskReport(input);
    expectRiskStatus(missingHasMore, "unavailable");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitNexus discovery returns ok without spawning for empty scope", async () => {
  const result = await new GitNexusContextProvider({ launcher: "/missing" }).riskReport({
    ...base,
    changed_files: [],
  });
  expect(result).toEqual({ status: "ok", entries: [], summary: "0 changed symbols" });
});

test("GitNexus impact keeps exact siblings while degrading uncertain evidence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-"));
  try {
    const result = await discovered(
      dir,
      {
        changed_symbols: [
          { uid: "one", file: "src/a.ts", name: "one", kind: "function", line: 1 },
          { uid: "two", file: "src/a.ts", name: "two", kind: "function", line: 2 },
        ],
      },
      base,
      [
        {
          target: { id: "one" },
          risk: "LOW",
          epistemic: "exact",
          summary: { direct: 2 },
          byDepthCounts: { 1: 2 },
          affected_processes: [
            { id: "p", label: "first" },
            { id: "p", label: "second" },
          ],
        },
        {
          target: { id: "two" },
          risk: "UNKNOWN",
          epistemic: "lower-bound",
          summary: { direct: 1 },
          affected_processes: [],
        },
      ],
    );
    expectRiskStatus(result, "partial");
    expect(result.entries).toEqual([
      { file: "src/a.ts", symbol: "one", fan_in: 2, flows: ["first"], has_test: "unknown", priority: "low" },
      { file: "src/a.ts", symbol: "two", fan_in: -1, flows: [], has_test: "unknown", priority: "medium" },
    ]);
    expect(result.notes).toContain("GitNexus impact: attempted=2 completed=1 degraded=1");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitNexus impact MCP errors are unavailable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-impact-error-"));
  try {
    const input = await gitInput(dir);
    const launcher = await mcpServer(
      dir,
      `const head = ${JSON.stringify(input.head_sha)};
function handle(request) {
  if (!Number.isInteger(request.id)) return;
  if (request.method === "initialize") return send({ jsonrpc: "2.0", id: request.id, result: {} });
  const name = request.params?.name;
  if (name === "impact") return send({ jsonrpc: "2.0", id: request.id, error: { message: "impact unavailable" } });
  const value = name === "list_repos"
    ? { repositories: [{ path: ${JSON.stringify(dir)}, lastCommit: head }] }
    : { changed_symbols: [{ uid: "one", file: "src/a.ts", name: "one", kind: "function", line: 1 }] };
  send({ jsonrpc: "2.0", id: request.id, result: { content: [{ type: "text", text: JSON.stringify(value) }] } });
}`,
    );
    const result = await new GitNexusContextProvider({ launcher }).riskReport(input);
    expectRiskStatus(result, "unavailable");
    expect(result.entries).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("GitNexus accepts live UID symbols without a location", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-live-uid-"));
  try {
    const input = await gitInput(dir, { ...base, changed_files: ["src/math.js"] });
    const log = join(dir, "calls");
    const result = await new GitNexusContextProvider({
      launcher: await riskServer(
        dir,
        log,
        input.head_sha,
        {
          changed_symbols: [
            {
              id: "Function:src/math.js:increment",
              name: "increment",
              type: "Function",
              filePath: "src/math.js",
              change_type: "touched",
            },
          ],
        },
        [
          {
            target: { id: "Function:src/math.js:increment" },
            risk: "LOW",
            epistemic: "exact",
            summary: { direct: 2 },
            byDepthCounts: { 1: 2 },
            affected_processes: [],
          },
        ],
      ),
    }).riskReport(input);
    expectRiskStatus(result, "ok");
    expect(result.entries).toEqual([
      {
        file: "src/math.js",
        symbol: "increment",
        fan_in: 2,
        flows: [],
        has_test: "unknown",
        priority: "low",
      },
    ]);
    expect(JSON.parse(await readFile(log, "utf8"))).toContainEqual(
      expect.objectContaining({
        name: "impact",
        args: expect.objectContaining({ target_uid: "Function:src/math.js:increment" }),
      }),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitNexus degrades missing-line composite symbols and dedupes UIDs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-uid-shape-"));
  try {
    const malformed = await discovered(
      dir,
      { changed_symbols: [{ filePath: "src/math.js", name: "increment", type: "Function" }] },
      { ...base, changed_files: ["src/math.js"] },
    );
    expectRiskStatus(malformed, "partial");
    expect(malformed.entries).toEqual([]);
    expect(malformed.notes?.join(" ")).toContain("malformed=1");
    const duplicates = await discovered(
      dir,
      {
        changed_symbols: [
          { id: "Function:shared", filePath: "src/z.js", name: "later", type: "Function" },
          { id: "Function:shared", filePath: "src/a.js", name: "first", type: "Function" },
        ],
      },
      { ...base, changed_files: ["src/a.js", "src/z.js"] },
    );
    expect(duplicates.entries).toEqual([
      { file: "src/a.js", symbol: "first", fan_in: 0, flows: [], has_test: "unknown", priority: "low" },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitNexus check requires a matching, complete indexed repository", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-check-"));
  try {
    const input = await gitInput(dir);
    const repo = await realpath(dir);
    expect((await new GitNexusContextProvider().check(dir)).detail).toBe("GitNexus launcher missing");
    const mismatch = await new GitNexusContextProvider({
      launcher: await riskServer(repo, join(repo, "mismatch"), "0".repeat(40)),
    }).check(dir);
    expect(mismatch).toMatchObject({ ok: false, detail: "GitNexus index does not match repo HEAD" });
    const failed = await new GitNexusContextProvider({
      launcher: await checkServer(dir, { isError: true }),
    }).check(dir);
    expect(failed).toMatchObject({ ok: false, detail: expect.stringContaining("GitNexus unavailable") });
    const exact = await new GitNexusContextProvider({
      launcher: await riskServer(repo, join(repo, "exact"), input.head_sha),
    }).check(dir);
    expect(exact).toEqual({ ok: true, detail: "GitNexus index matches repo HEAD" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitNexus custom fan-in escalates exact matching impact", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-threshold-"));
  try {
    const input = await gitInput(dir);
    const result = await new GitNexusContextProvider({
      escalateFanIn: 2,
      launcher: await riskServer(
        dir,
        join(dir, "calls"),
        input.head_sha,
        { changed_symbols: [{ file: "src/a.ts", name: "fn", kind: "function", line: 1 }] },
        [
          {
            target: { name: "fn", filePath: "src/a.ts", type: "function" },
            risk: "LOW",
            epistemic: "exact",
            summary: { direct: 2 },
            byDepthCounts: { 1: 2 },
            affected_processes: [],
          },
        ],
      ),
    }).riskReport(input);
    expect(result.entries[0]).toMatchObject({ fan_in: 2, priority: "high" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
function expectRiskStatus(
  result: { status: string; notes?: string[]; entries: unknown },
  status: string,
): void {
  if (result.status !== status)
    throw new Error(
      `expected risk status ${status}: ${JSON.stringify({ status: result.status, notes: result.notes, entries: result.entries }).slice(0, 2_000)}`,
    );
}

async function checkServer(dir: string, toolResult: unknown) {
  return mcpServer(
    dir,
    `const tool = ${JSON.stringify(toolResult)};
function handle(request) {
  if (!Number.isInteger(request.id)) return;
  const result = request.method === "initialize" ? {} : tool?.isError ? tool : { content: [{ type: "text", text: JSON.stringify(tool) }] };
  send({ jsonrpc: "2.0", id: request.id, result });
}`,
  );
}

async function report(dir: string, responses: { id: number }[]) {
  const launcher = await mcpServer(
    dir,
    `const responses = ${JSON.stringify(responses)};
function handle(request) {
  if (!Number.isInteger(request.id)) return;
  const response = responses.find((value) => value.id === request.id);
  if (response) send(response);
}`,
  );
  return new GitNexusContextProvider({ launcher }).riskReport({ ...base, repo: dir, cwd: dir });
}

async function gitInput(dir: string, input: ReviewInput = base): Promise<ReviewInput> {
  await Bun.$`git -C ${dir} init -q`;
  await Bun.$`git -C ${dir} -c user.name=revu -c user.email=revu@example.invalid commit --allow-empty -qm init`;
  return {
    ...input,
    repo: dir,
    cwd: dir,
    head_sha: (await Bun.$`git -C ${dir} rev-parse HEAD`.text()).trim(),
  };
}
async function discovered(dir: string, value: unknown, input: ReviewInput = base, impacts: unknown[] = []) {
  const testInput = await gitInput(dir, input);
  return new GitNexusContextProvider({
    launcher: await riskServer(dir, join(dir, crypto.randomUUID()), testInput.head_sha, value, impacts),
  }).riskReport(testInput);
}
async function fake(dir: string, script: string) {
  const path = join(dir, `${crypto.randomUUID()}.cjs`);
  await writeFile(path, script);
  await chmod(path, 0o755);
  return path;
}

async function descendantExited(path: string) {
  const raw = (await readFile(path, "utf8")).trim();
  if (!/^[1-9]\d*$/.test(raw)) throw new Error("fixture descendant pid invalid");
  const pid = Number(raw);
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid)
    throw new Error("fixture descendant pid invalid");
  for (let i = 0; i < 25; i++) {
    await Bun.sleep(10);
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ESRCH") return;
      throw error;
    }
  }
  throw new Error("fixture descendant did not exit");
}
async function ownedGroupExited(path: string) {
  const raw = (await readFile(path, "utf8")).trim();
  if (!/^[1-9]\d*$/.test(raw)) throw new Error("fixture process group invalid");
  const pid = Number(raw);
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid)
    throw new Error("fixture process group invalid");
  for (let i = 0; i < 25; i++) {
    await Bun.sleep(10);
    try {
      process.kill(-pid, 0);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ESRCH") return;
      throw error;
    }
  }
  throw new Error("fixture process group did not exit");
}
async function terminateDescendant(path: string) {
  const raw = (await readFile(path, "utf8").catch(() => "")).trim();
  if (!/^[1-9]\d*$/.test(raw)) return;
  const pid = Number(raw);
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  await descendantExited(path);
}
async function terminateOwnedGroup(path: string) {
  const raw = (await readFile(path, "utf8").catch(() => "")).trim();
  if (!/^[1-9]\d*$/.test(raw)) return;
  const pid = Number(raw);
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    return;
  }
  await ownedGroupExited(path);
}

async function mcpServer(dir: string, handler: string) {
  return fake(
    dir,
    `let input = Buffer.alloc(0);
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
${handler}
process.stdin.on("data", (chunk) => {
  input = Buffer.concat([input, Buffer.from(chunk)]);
  while (true) {
    const header = input.indexOf("\\r\\n\\r\\n");
    if (header < 0) return;
    const length = /Content-Length: (\\d+)/i.exec(input.subarray(0, header).toString("ascii"));
    if (!length) return;
    const start = header + 4; const end = start + Number(length[1]);
    if (input.length < end) return;
    const request = JSON.parse(input.subarray(start, end).toString("utf8"));
    input = input.subarray(end); handle(request);
  }
});`,
  );
}

async function server(dir: string, log: string) {
  return mcpServer(
    dir,
    `const fs = require("node:fs");
const ids = new Set();
function handle(request) {
  if (!Number.isInteger(request.id) || ids.has(request.id)) return;
  ids.add(request.id);
  fs.writeFileSync(${JSON.stringify(log)}, [...ids].join(","));
  send({ jsonrpc: "2.0", id: request.id, result: request.id === 1 ? {} : { name: request.params?.name } });
}`,
  );
}

async function riskServer(
  dir: string,
  log: string,
  lastCommit: string,
  detect: unknown = { changed_symbols: [{ file: "src/a.ts", name: "fn", kind: "function", line: 1 }] },
  impacts: unknown[] = [],
) {
  return mcpServer(
    dir,
    `const fs = require("node:fs");
const calls = []; let impactIndex = 0;
const impacts = ${JSON.stringify(impacts)};
function handle(request) {
  if (!Number.isInteger(request.id)) return;
  const name = request.params?.name; const args = request.params?.arguments ?? {};
  if (name) { calls.push({ name, args }); fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify(calls)); }
  const value = request.method === "initialize" ? {}
    : name === "list_repos" ? { repositories: [{ path: ${JSON.stringify(dir)}, lastCommit: ${JSON.stringify(lastCommit)} }] }
    : name === "impact" ? impacts[impactIndex++] ?? { target: args.target_uid ? { id: args.target_uid } : { name: args.target, filePath: args.file_path, type: args.kind }, risk: "LOW", epistemic: "exact", summary: { direct: 0 }, byDepthCounts: { 1: 0 }, affected_processes: [] }
    : ${JSON.stringify(detect)};
  const result = request.method === "initialize" ? value : { content: [{ type: "text", text: JSON.stringify(value) }] };
  send({ jsonrpc: "2.0", id: request.id, result });
}`,
  );
}

async function pagedRiskServer(dir: string, log: string, pages: unknown[]) {
  return mcpServer(
    dir,
    `const fs = require("node:fs");
const calls = []; const pages = ${JSON.stringify(pages)};
function handle(request) {
  if (!Number.isInteger(request.id)) return;
  const name = request.params?.name; const args = request.params?.arguments ?? {};
  if (name) { calls.push({ name, args }); fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify(calls)); }
  const value = request.method === "initialize" ? {}
    : name === "list_repos" ? pages[Math.floor((args.offset ?? 0) / 200)] ?? pages[0]
    : name === "impact" ? { target: { name: "fn", filePath: "src/a.ts", type: "function" }, risk: "LOW", epistemic: "exact", summary: { direct: 0 }, byDepthCounts: { 1: 0 }, affected_processes: [] }
    : { changed_symbols: [{ file: "src/a.ts", name: "fn", kind: "function", line: 1 }] };
  const result = request.method === "initialize" ? value : { content: [{ type: "text", text: JSON.stringify(value) }] };
  send({ jsonrpc: "2.0", id: request.id, result });
}`,
  );
}
