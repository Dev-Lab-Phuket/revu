import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitContextProvider } from "../src/context/git.ts";
import { GitNexusContextProvider } from "../src/context/gitnexus.ts";
import type { ContextProvider } from "../src/context/provider.ts";
import { runRiskStage } from "../src/stages/risk.ts";
import type { ReviewInput, RiskReport } from "../src/types.ts";

const input: ReviewInput = {
  repo: "/indexed",
  cwd: "/worktree",
  mode: "branch",
  base_sha: "a".repeat(40),
  head_sha: "b".repeat(40),
  changed_files: ["src/a.ts"],
  hunks: [{ file: "src/a.ts", text: "", new_start: 1, new_lines: 1, added_lines: [1] }],
};

test("GitNexus MCP maps call args and risk entries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-"));
  try {
    const log = join(dir, "stdin.ndjson");
    const testInput = await gitInput(dir);
    const launcher = await fakeMcp(dir, log, testInput.head_sha, {
      changed_symbols: [{ file: "src/a.ts", name: "fn", kind: "function", line: 1 }],
      impact: {
        target: { name: "fn", filePath: "src/a.ts", type: "function" },
        risk: "LOW",
        epistemic: "exact",
        summary: { direct: 0 },
        byDepthCounts: { 1: 0 },
        affected_processes: [
          { id: "p1", label: "p1" },
          { id: "p2", label: "p2" },
        ],
      },
    });
    const report = await new GitNexusContextProvider({ launcher }).riskReport(testInput);
    expect(report.entries).toEqual([
      {
        file: "src/a.ts",
        symbol: "fn",
        fan_in: 0,
        flows: ["p1", "p2"],
        has_test: "unknown",
        priority: "low",
      },
    ]);
    const calls = await Bun.file(log).text();
    expect(calls).toContain("Content-Length:");
    expect(calls).toContain("tools/call");
    expect(calls).toContain("detect_changes");
    expect(calls).toContain(`\"repo\":\"${testInput.repo}\"`);
    expect(calls).toContain(`\"worktree\":\"${testInput.cwd}\"`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Git provider is partial, never high, and marks heuristic priorities ineligible", async () => {
  const report = await new GitContextProvider(async () => ({
    code: 0,
    stdout: "src/other.ts\nsrc/another.ts\nsrc/third.ts\nsrc/fourth.ts\nsrc/fifth.ts\nsrc/sixth.ts\n",
    stderr: "",
  })).riskReport(input);
  expect(report.status).toBe("partial");
  expect(report.entries[0]).toMatchObject({ fan_in: -1, priority: "medium" });
  expect(report.entries.some((entry) => entry.priority === "high")).toBe(false);
  expect(report.notes).toContain("priorities are grep heuristics; escalation not eligible");
});

test("GitNexus MCP failures are unavailable and trusted partial discovery retains exact impact", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-"));
  try {
    const testInput = await gitInput(dir);
    const partial = await new GitNexusContextProvider({
      launcher: await fakeMcp(dir, join(dir, "a"), testInput.head_sha, {
        partial: true,
        changed_symbols: [{ file: "src/a.ts", name: "fn", kind: "function", line: 1 }],
      }),
    }).riskReport(testInput);
    expect(partial.status).toBe("partial");
    expect(partial.entries[0]).toMatchObject({ fan_in: 0, priority: "low" });
    expect(
      (
        await new GitNexusContextProvider({
          launcher: await fakeRaw(dir, "not json\n"),
          timeoutMs: 10,
        }).riskReport(testInput)
      ).status,
    ).toBe("unavailable");
    expect(
      (await new GitNexusContextProvider({ launcher: join(dir, "missing.cjs") }).riskReport(testInput))
        .status,
    ).toBe("unavailable");
    expect(
      (
        await new GitNexusContextProvider({ launcher: await fakeRaw(dir, "", 2), timeoutMs: 10 }).riskReport(
          testInput,
        )
      ).status,
    ).toBe("unavailable");
    expect(
      (
        await new GitNexusContextProvider({ launcher: await fakeHang(dir), timeoutMs: 10 }).riskReport(
          testInput,
        )
      ).status,
    ).toBe("unavailable");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitNexus MCP parses framed, noisy, and multi-id output", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-"));
  const pidPath = join(dir, "pid");
  let cleaned = false;
  const token = crypto.randomUUID();
  try {
    const log = join(dir, "stdin.ndjson");
    const tracePath = join(dir, "trace.json");
    const exited = join(dir, "exited");
    const testInput = await gitInput(dir);
    const launcher = await fakeMcp(
      dir,
      log,
      testInput.head_sha,
      {
        changed_symbols: [{ filePath: "src/a.ts", name: "fn", type: "function", location: { line: 1 } }],
        impact: {
          target: { name: "fn", filePath: "src/a.ts", type: "function" },
          risk: "LOW",
          epistemic: "exact",
          summary: { direct: 0 },
          byDepthCounts: { 1: 0 },
          affected_processes: [],
        },
      },
      {
        coalesce: true,
        exitLog: exited,
        fragment: true,
        framed: true,
        noisy: true,
        pidPath,
        token,
        tracePath,
      },
    );
    const report = await new GitNexusContextProvider({ launcher, timeoutMs: 10_000 }).riskReport(testInput);
    expect(report.status).toBe("ok");
    expect(report.entries[0]?.file).toBe("src/a.ts");
    const calls = await Bun.file(log).text();
    expect(calls).toContain("Content-Length:");
    const trace = await Bun.file(tracePath).json();
    expect(trace.requests.filter((request: { id?: number }) => request.id !== undefined)).toEqual([
      { id: 1, method: "initialize" },
      { id: 2, method: "tools/call", name: "list_repos" },
      { id: 3, method: "tools/call", name: "detect_changes" },
      { id: 4, method: "tools/call", name: "impact" },
    ]);
    expect(trace.responseIds).toEqual([99, 1, 2, 3, 4]);
    expect(trace.fragmented).toBeGreaterThan(0);
    expect(trace.coalesced).toBeGreaterThan(0);
    expect(trace.token).toBe(token);
    expect(trace.pid).toBeNumber();
    expect(await Bun.file(exited).text()).toBe("exited");
    cleaned = true;
  } finally {
    if (!cleaned) await stopFake(pidPath, token);
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitNexus MCP malformed frames fail unavailable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-"));
  try {
    for (const stdout of ["Content-Length: 999\r\n\r\n{}", "Content-Length: x\r\n\r\n{}"]) {
      const report = await new GitNexusContextProvider({
        launcher: await fakeRaw(dir, stdout),
        timeoutMs: 10,
      }).riskReport({
        ...input,
        repo: dir,
      });
      expect(report.status).toBe("unavailable");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitNexus MCP empty symbols ok without changed files and partial with changed files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-"));
  try {
    const empty = { changed_symbols: [] };
    const testInput = await gitInput(dir);
    const ok = await new GitNexusContextProvider({
      launcher: await fakeMcp(dir, join(dir, "ok"), testInput.head_sha, empty),
    }).riskReport({
      ...input,
      repo: dir,
      changed_files: [],
      hunks: [],
    });
    expect(ok.status).toBe("ok");
    const partial = await new GitNexusContextProvider({
      launcher: await fakeMcp(dir, join(dir, "partial"), testInput.head_sha, empty),
    }).riskReport({
      ...testInput,
      repo: dir,
    });
    expect(partial.status).toBe("partial");
    expect(partial.notes?.join("\n")).toContain("uncovered=src/a.ts");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitNexus MCP waits for split framed response and split UTF-8", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-"));
  try {
    const testInput = await gitInput(dir);
    const launcher = await fakeSplitFrame(dir, testInput.head_sha, {
      changed_symbols: [{ file: "src/a.ts", name: "fn-é", kind: "function", line: 1 }],
    });
    const report = await new GitNexusContextProvider({ launcher, timeoutMs: 2_000 }).riskReport(testInput);
    expect(report.status).not.toBe("unavailable");
    expect(report.entries[0]?.symbol).toBe("fn-é");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitNexus MCP reports unrecognized symbol shapes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-"));
  try {
    const testInput = await gitInput(dir);
    const mixed = await new GitNexusContextProvider({
      launcher: await fakeMcp(dir, join(dir, "mixed"), testInput.head_sha, {
        changed_symbols: [{ file: "src/a.ts", name: "fn", kind: "function", line: 1 }, { wat: true }],
      }),
    }).riskReport(testInput);
    expect(mixed.status).toBe("partial");
    expect(mixed.notes?.join("\n")).toContain("malformed=1");
    const none = await new GitNexusContextProvider({
      launcher: await fakeMcp(dir, join(dir, "none"), testInput.head_sha, {
        changed_symbols: [{ wat: true }],
      }),
    }).riskReport(testInput);
    expect(none.status).toBe("partial");
    expect(none.notes?.join("\n")).toContain("malformed=1");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GitNexus MCP sanitizes hostile git env and enforces output cap", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gn-"));
  const oldGitDir = Bun.env.GIT_DIR;
  const oldBenign = Bun.env.REVU_BENIGN;
  const oldGitIndex = Bun.env.GIT_INDEX_FILE;
  const oldGitWorkTree = Bun.env.GIT_WORK_TREE;
  try {
    const testInput = await gitInput(dir);
    Bun.env.GIT_DIR = "/hostile";
    Bun.env.REVU_BENIGN = "kept";
    Bun.env.GIT_INDEX_FILE = "/hostile-index";
    Bun.env.GIT_WORK_TREE = "/hostile-worktree";
    const envReport = await new GitNexusContextProvider({ launcher: await fakeEnvMcp(dir) }).riskReport(
      testInput,
    );
    expect(envReport.entries[0]?.symbol).toBe("kept:clean");
    const capped = await new GitNexusContextProvider({
      launcher: await fakeRaw(dir, "x".repeat(100)),
      maxOutputBytes: 10,
    }).riskReport({ ...input, repo: dir });
    expect(capped.status).toBe("unavailable");
    expect(capped.notes?.join("\n")).toContain("output exceeded");
  } finally {
    if (oldGitDir === undefined) Bun.env.GIT_DIR = undefined;
    else Bun.env.GIT_DIR = oldGitDir;
    if (oldBenign === undefined) Bun.env.REVU_BENIGN = undefined;
    else Bun.env.REVU_BENIGN = oldBenign;
    if (oldGitIndex === undefined) Bun.env.GIT_INDEX_FILE = undefined;
    else Bun.env.GIT_INDEX_FILE = oldGitIndex;
    if (oldGitWorkTree === undefined) Bun.env.GIT_WORK_TREE = undefined;
    else Bun.env.GIT_WORK_TREE = oldGitWorkTree;
    await rm(dir, { recursive: true, force: true });
  }
});

test("risk stage emits only explicit line-safe test gaps", async () => {
  const provider: ContextProvider = {
    name: "fake",
    toolHints: () => "fake",
    async riskReport(): Promise<RiskReport> {
      return {
        status: "ok",
        summary: "x",
        entries: [{ file: "src/a.ts", symbol: "fn", fan_in: -1, flows: [], has_test: "no", priority: "low" }],
      };
    },
    async excerpt() {
      return "1: x";
    },
    async check() {
      return { ok: true, detail: "ok" };
    },
  };
  expect((await runRiskStage(input, provider)).findings).toHaveLength(1);
  let excerpts = 0;
  const blankSymbols: ContextProvider = {
    ...provider,
    riskReport: async () => ({
      status: "ok",
      summary: "x",
      entries: [
        { file: "src/a.ts", symbol: "", fan_in: -1, flows: [], has_test: "no", priority: "low" },
        { file: "src/a.ts", symbol: "  ", fan_in: -1, flows: [], has_test: "no", priority: "low" },
      ],
    }),
    async excerpt() {
      excerpts++;
      return "1: x";
    },
  };
  expect((await runRiskStage(input, blankSymbols)).findings).toEqual([]);
  expect(excerpts).toBe(0);
  const unknown: ContextProvider = {
    ...provider,
    riskReport: async () => ({
      status: "ok",
      summary: "x",
      entries: [
        { file: "src/a.ts", symbol: "fn", fan_in: -1, flows: [], has_test: "unknown", priority: "low" },
      ],
    }),
  };
  expect((await runRiskStage(input, unknown)).findings).toHaveLength(0);
  const classified = {
    "src/a.ts": "source",
    "test/a.test.ts": "test",
  } as const;
  expect(
    (
      await runRiskStage({ ...input, changed_files: ["src/a.ts", "test/a.test.ts"] }, provider, {
        classifications: classified,
      })
    ).findings,
  ).toHaveLength(0);
});

function frame(message: unknown): string {
  const body = JSON.stringify(message);
  return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
}

async function fakeMcp(
  dir: string,
  log: string,
  inventory: string,
  payload: Record<string, unknown>,
  options: {
    coalesce?: boolean;
    exitLog?: string;
    fragment?: boolean;
    framed?: boolean;
    responseFragment?: boolean;
    noisy?: boolean;
    pidPath?: string;
    token?: string;
    tracePath?: string;
  } = {},
): Promise<string> {
  const token = options.token ?? crypto.randomUUID();
  const launcher = join(dir, `${token}.cjs`);
  await writeFile(
    launcher,
    `const fs = require("node:fs");
const payload = ${JSON.stringify(payload)};
const inventory = ${JSON.stringify(inventory)};
const framed = ${options.framed ?? false};
const exitLog = ${JSON.stringify(options.exitLog)};
const fragment = ${options.fragment ?? false};
const responseFragment = ${options.responseFragment ?? false};
const coalesce = ${options.coalesce ?? false};
const pidPath = ${JSON.stringify(options.pidPath)};
const tracePath = ${JSON.stringify(options.tracePath)};
const trace = { token: ${JSON.stringify(token)}, pid: process.pid, requests: [], responseIds: [], fragmented: 0, coalesced: 0 };
const save = () => { if (tracePath) fs.writeFileSync(tracePath, JSON.stringify(trace)); };
if (pidPath) fs.writeFileSync(pidPath, JSON.stringify({ pid: String(process.pid), token: trace.token }));
if (${options.noisy ?? false}) process.stdout.write("noise\\n");
const send = (id, result) => {
  trace.responseIds.push(id); save();
  const response = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, result }));
  const packet = framed ? Buffer.concat([Buffer.from("Content-Length: " + response.length + "\\r\\n\\r\\n"), response]) : Buffer.concat([response, Buffer.from("\\n")]);
  const utf8 = responseFragment && framed ? packet.indexOf(Buffer.from("é")) : -1;
  if (utf8 >= 0) { trace.fragmented++; process.stdout.write(packet.subarray(0, utf8 + 1)); setTimeout(() => process.stdout.write(packet.subarray(utf8 + 1)), 0); }
  else process.stdout.write(packet);
};
if (tracePath) send(99, {});
process.on("exit", () => { save(); if (exitLog) fs.writeFileSync(exitLog, "exited"); });
process.on("SIGTERM", () => process.exit(0));
const delimiter = Buffer.from([13, 10, 13, 10]);
let input = Buffer.alloc(0), pending = Buffer.alloc(0), timer;
const handle = (request) => {
  const name = request.params?.name;
  const args = request.params?.arguments ?? {};
  if (Number.isInteger(request.id)) trace.requests.push({ id: request.id, method: request.method, ...(name ? { name } : {}) });
  const value = request.method === "initialize" ? {}
    : name === "list_repos" ? { repositories: [{ path: ${JSON.stringify(dir)}, lastCommit: inventory }] }
    : name === "detect_changes" ? payload
    : name === "impact" ? payload.impact ?? { target: args.target_uid ? { id: args.target_uid } : { name: args.target, filePath: args.file_path, type: args.kind }, risk: "LOW", epistemic: "exact", summary: { direct: 0 }, byDepthCounts: { 1: 0 }, affected_processes: [] }
    : {};
  save();
  if (Number.isInteger(request.id)) send(request.id, request.method === "initialize" ? value : { content: [{ type: "text", text: JSON.stringify(value) }] });
};
const consume = (chunk) => {
  input = Buffer.concat([input, chunk]);
  let count = 0;
  while (true) {
    const header = input.indexOf(delimiter);
    if (header < 0) break;
    const length = /Content-Length: (\\d+)/i.exec(input.subarray(0, header).toString("ascii"));
    if (!length) break;
    const start = header + 4, end = start + Number(length[1]);
    if (input.length < end) break;
    const request = JSON.parse(input.subarray(start, end).toString("utf8"));
    input = input.subarray(end); count++; handle(request);
  }
  if (count > 1) { trace.coalesced++; save(); }
};
const receive = (chunk) => {
  if (fragment && chunk.length > 1) {
    const split = Math.floor(chunk.length / 2); trace.fragmented++; consume(chunk.subarray(0, split)); consume(chunk.subarray(split));
  } else consume(chunk);
};
if (coalesce) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", method: "notifications/probe" }));
  const packet = Buffer.concat([Buffer.from("Content-Length: " + body.length), delimiter, body]);
  consume(Buffer.concat([packet, packet]));
}
const flush = () => { timer = undefined; const chunk = pending; pending = Buffer.alloc(0); receive(chunk); };
process.stdin.on("data", (chunk) => {
  const bytes = Buffer.from(chunk);
  fs.writeFileSync(${JSON.stringify(log)}, bytes, { flag: "a" });
  if (!coalesce) return receive(bytes);
  pending = Buffer.concat([pending, bytes]);
  if (!timer) timer = setTimeout(flush, 10);
});
process.stdin.on("end", () => { if (pending.length) flush(); process.exit(0); });`,
  );
  await chmod(launcher, 0o755);
  return launcher;
}
async function stopFake(pidPath: string, token: string): Promise<void> {
  const fixture = (await Bun.file(pidPath)
    .json()
    .catch(() => undefined)) as unknown;
  if (!fixture || typeof fixture !== "object") return;
  const { pid, token: identity } = fixture as { pid?: unknown; token?: unknown };
  if (
    identity !== token ||
    typeof pid !== "string" ||
    !/^[1-9]\d*$/.test(pid) ||
    !Number.isSafeInteger(Number(pid)) ||
    Number(pid) <= 1 ||
    Number(pid) === process.pid
  )
    return;
  try {
    process.kill(Number(pid), "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    throw error;
  }
  for (let i = 0; i < 25; i++) {
    await Bun.sleep(10);
    try {
      process.kill(Number(pid), 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      throw error;
    }
  }
  throw new Error("fixture process did not exit");
}
async function gitInput(dir: string): Promise<ReviewInput> {
  await Bun.$`git -C ${dir} init -q`;
  await Bun.$`git -C ${dir} -c user.name=revu -c user.email=revu@example.invalid commit --allow-empty -qm init`;
  return {
    ...input,
    repo: dir,
    cwd: dir,
    head_sha: (await Bun.$`git -C ${dir} rev-parse HEAD`.text()).trim(),
  };
}
async function fakeRaw(dir: string, stdout: string, code = 0, waitForStdinEnd = false): Promise<string> {
  const launcher = join(dir, `${crypto.randomUUID()}.cjs`);
  const exit = waitForStdinEnd
    ? `process.stdin.resume(); process.stdin.on("end", () => process.exit(${code}));`
    : `process.exit(${code});`;
  await writeFile(launcher, `process.stdout.write(${JSON.stringify(stdout)}); ${exit}`);
  await chmod(launcher, 0o755);
  return launcher;
}
async function fakeHang(dir: string): Promise<string> {
  const launcher = join(dir, `${crypto.randomUUID()}.cjs`);
  await writeFile(launcher, "setTimeout(() => {}, 10000);");
  await chmod(launcher, 0o755);
  return launcher;
}
async function fakeSplitFrame(
  dir: string,
  inventory: string,
  payload: Record<string, unknown>,
): Promise<string> {
  return fakeMcp(dir, join(dir, `${crypto.randomUUID()}.log`), inventory, payload, {
    framed: true,
    fragment: true,
    responseFragment: true,
  });
}
async function fakeEnvMcp(dir: string): Promise<string> {
  const launcher = join(dir, `${crypto.randomUUID()}.cjs`);
  await writeFile(
    launcher,
    `const { execFileSync } = require("node:child_process");
process.stdin.on("data", (chunk) => {
  const input = String(chunk);
  let request; try { request = JSON.parse(input.slice(input.lastIndexOf("\\r\\n\\r\\n") + 4)); } catch { return; }
  if (!Number.isInteger(request.id)) return;
  const name = request.params?.name; const args = request.params?.arguments ?? {};
  const dirty = process.env.GIT_DIR || process.env.GIT_INDEX_FILE || process.env.GIT_WORK_TREE;
  const symbol = process.env.REVU_BENIGN + ":" + (dirty ? "dirty" : "clean");
  const value = request.method === "initialize" ? {}
    : name === "list_repos" ? { repositories: [{ path: ${JSON.stringify(dir)}, lastCommit: execFileSync("git", ["-C", ${JSON.stringify(dir)}, "rev-parse", "HEAD"], { encoding: "utf8" }).trim() }] }
    : name === "detect_changes" ? { changed_symbols: [{ file: "src/a.ts", name: symbol, kind: "function", line: 1 }] }
    : { target: { name: symbol, filePath: args.file_path, type: args.kind }, risk: "LOW", epistemic: "exact", summary: { direct: 0 }, byDepthCounts: { 1: 0 }, affected_processes: [] };
  const result = request.method === "initialize" ? value : { content: [{ type: "text", text: JSON.stringify(value) }] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
});`,
  );
  await chmod(launcher, 0o755);
  return launcher;
}
const liveTest = process.env.REVU_LIVE_GITNEXUS === "1" ? test : test.skip;
liveTest(
  "live GitNexus risk report is read-only",
  async () => {
    const head = (await Bun.$`git rev-parse HEAD`.text()).trim();
    const report = await new GitNexusContextProvider().riskReport({
      ...input,
      repo: process.cwd(),
      cwd: process.cwd(),
      base_sha: head,
      head_sha: head,
    });
    expect(report.status).not.toBe("unavailable");
    expect(["ok", "partial"]).toContain(report.status);
  },
  90_000,
);
