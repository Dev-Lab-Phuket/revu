import { expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DirectRunner } from "../../src/runner/direct.ts";
import { loadAgentRegistry } from "../../src/runner/registry.ts";
import { RunFailure } from "../../src/runner/runner.ts";
import { normalizeToolPolicy } from "../../src/tools/policy.ts";

import { chatFixture, codexOptions } from "./codex-fixture.ts";

const options = { agent: "reviewer", model: "openai/gpt", prompt: "review", toolBudget: 2 } as const;
const toolCall = [{ id: "context", function: { name: "gitnexus_context", arguments: '{"name":"target"}' } }];
const answer = (content: string, tool_calls?: typeof toolCall) => ({
  content,
  finish_reason: "stop",
  usage: { prompt_tokens: 1, cached_tokens: 0, completion_tokens: 1, reasoning_tokens: 0 },
  ...(tool_calls ? { tool_calls } : {}),
});

async function sandbox() {
  const task = await mkdtemp(join(tmpdir(), "revu-runner-task-"));
  const trusted = await mkdtemp(join(tmpdir(), "revu-runner-gn-"));
  const log = join(trusted, "lifecycle.json");
  const launcher = join(trusted, "gitnexus.cjs");
  const script = [
    "let input = Buffer.alloc(0);",
    "const fs = require('node:fs'); const { spawn } = require('node:child_process');",
    "const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');",
    "process.stdin.on('data', (chunk) => { input = Buffer.concat([input, Buffer.from(chunk)]); while (true) {",
    "const header = input.indexOf('\\r\\n\\r\\n'); if (header < 0) return;",
    "const match = /Content-Length: (\\d+)/i.exec(input.subarray(0, header).toString('ascii')); if (!match) return;",
    "const start = header + 4, end = start + Number(match[1]); if (input.length < end) return;",
    "const request = JSON.parse(input.subarray(start, end).toString('utf8')); input = input.subarray(end);",
    "if (request.id === 1) send({ jsonrpc: '2.0', id: 1, result: {} });",
    "else if (request.id) { const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); fs.writeFileSync(__LOG__, JSON.stringify({ launcher: process.pid, child: child.pid, request: request.params.name })); }",
    "} });",
  ]
    .join("\n")
    .replace("__LOG__", JSON.stringify(log));
  await writeFile(launcher, script);
  await chmod(launcher, 0o755);
  return {
    task,
    trusted,
    log,
    policy: normalizeToolPolicy({ ignore: [], gitnexus: { launcher, cwd: trusted, repo: "trusted-repo" } }),
  };
}

async function lifecycle(path: string): Promise<{ launcher: number; child: number; request: string }> {
  const until = Date.now() + 750;
  while (Date.now() < until) {
    try {
      return JSON.parse(await readFile(path, "utf8"));
    } catch {
      await Bun.sleep(10);
    }
  }
  throw new Error(
    `GitNexus tool did not enter execution: ${await readFile(path, "utf8").catch(() => "no lifecycle record")}`,
  );
}
async function reaped(pid: number): Promise<boolean> {
  const until = Date.now() + 750;
  while (Date.now() < until) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await Bun.sleep(10);
  }
  return false;
}
async function makeRunner(
  policy: ReturnType<typeof normalizeToolPolicy>,
  request: NonNullable<ConstructorParameters<typeof DirectRunner>[0]["request"]>,
  transport: "openai-compatible" | "openai-codex",
) {
  if (transport === "openai-codex") {
    const fixture = await codexOptions(chatFixture(request));
    return new DirectRunner({ ...fixture.options, registry: loadAgentRegistry(), policy });
  }
  return new DirectRunner({
    endpoints: {
      local: {
        transport: "openai-compatible",
        base_url: "http://127.0.0.1:1",
        request_timeout_ms: 1_000,
        prompt_cache_key: false,
        reasoning_effort: false,
        provider_routing: false,
      },
    },
    models: [["openai/gpt", "local"]],
    registry: loadAgentRegistry(),
    policy,
    request,
  });
}
async function absent(path: string): Promise<boolean> {
  return !(await Bun.file(path).exists());
}

for (const transport of ["openai-compatible", "openai-codex"] as const) {
  const runner = (policy: Parameters<typeof makeRunner>[0], request: Parameters<typeof makeRunner>[1]) =>
    makeRunner(policy, request, transport);
  test(`${transport}: caller abort during a GitNexus tool run reaps launcher group and skips finalizer`, async () => {
    const fixture = await sandbox();
    const controller = new AbortController();
    let requests = 0;
    try {
      const running = (
        await runner(fixture.policy, async () => (++requests === 1 ? answer("", toolCall) : answer("final")))
      ).run({ ...options, cwd: fixture.task, signal: controller.signal });
      const entered = await lifecycle(fixture.log);
      controller.abort();
      await expect(running).rejects.toBeInstanceOf(RunFailure);
      await expect(running).rejects.toMatchObject({ message: "direct runner aborted" });
      expect(requests).toBe(1);
      expect(entered.request).toBe("context");
      expect(await reaped(entered.launcher)).toBe(true);
      expect(await reaped(entered.child)).toBe(true);
    } finally {
      await rm(fixture.task, { recursive: true, force: true });
      await rm(fixture.trusted, { recursive: true, force: true });
    }
    expect(await absent(fixture.task)).toBe(true);
    expect(await absent(fixture.trusted)).toBe(true);
  });

  test(`${transport}: main deadline aborts GitNexus then gives finalizer a fresh request deadline`, async () => {
    const fixture = await sandbox();
    const bodies: Record<string, unknown>[] = [];
    try {
      const result = await (
        await runner(fixture.policy, async (_endpoint, body) => {
          bodies.push(body);
          return bodies.length === 1 ? answer("", toolCall) : answer("final");
        })
      ).run({ ...options, cwd: fixture.task, timeoutMs: 1_000 });
      const entered = await lifecycle(fixture.log);
      expect(result).toMatchObject({ text: "final", timed_out: true, steps: 2 });
      expect(bodies).toHaveLength(2);
      expect(bodies[1]).toMatchObject({ tool_choice: "none" });
      expect(await reaped(entered.launcher)).toBe(true);
      expect(await reaped(entered.child)).toBe(true);
    } finally {
      await rm(fixture.task, { recursive: true, force: true });
      await rm(fixture.trusted, { recursive: true, force: true });
    }
    expect(await absent(fixture.task)).toBe(true);
    expect(await absent(fixture.trusted)).toBe(true);
  });
}
