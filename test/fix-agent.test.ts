import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fixPrompt, runFixer } from "../src/fix/agent.ts";
import { loadAgentRegistry } from "../src/runner/registry.ts";
import { RunFailure, type RunOptions, type RunResult, type Runner } from "../src/runner/runner.ts";

const usage = { input: 10, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 1 };

class FakeRunner implements Runner {
  readonly name = "fixer-test";
  readonly calls: RunOptions[] = [];

  constructor(private readonly next: RunResult | Error = result()) {}

  check = async () => ({ ok: true, detail: "ok" });

  run = async (options: RunOptions): Promise<RunResult> => {
    this.calls.push(options);
    if (this.next instanceof Error) throw this.next;
    return this.next;
  };
}

function result(overrides: Partial<RunResult> = {}): RunResult {
  return { text: "discarded", tokens_est: 99, usage, steps: 2, ...overrides };
}

describe("runFixer", () => {
  test("runs fixer once and discards model text", async () => {
    const runner = new FakeRunner(
      result({ timed_out: true, usageComplete: false, finalized_after_cap: true }),
    );
    const signal = new AbortController().signal;
    const prompt = `${fixPrompt}

## Finding
A bounded finding body.

## Allowlist
- src/example.ts`;

    expect(
      await runFixer({
        runner,
        cwd: "/isolated/worktree",
        prompt,
        model: "openai/fallback-reviewer",
        timeoutMs: 12_345,
        signal,
      }),
    ).toEqual({ usage, steps: 2, timed_out: true, usageComplete: false, finalized_after_cap: true });
    expect(runner.calls).toEqual([
      {
        agent: "fixer",
        cwd: "/isolated/worktree",
        prompt,
        model: "openai/fallback-reviewer",
        timeoutMs: 12_345,
        maxTurns: 40,
        signal,
      },
    ]);
  });

  test("propagates runner partial and abort failures", async () => {
    const partial = new RunFailure("timed out", { usage, steps: 1, timed_out: true });
    const runner = new FakeRunner(partial);
    const signal = new AbortController().signal;

    await expect(
      runFixer({ runner, cwd: "/isolated/worktree", prompt: "repair", timeoutMs: 1, signal }),
    ).rejects.toBe(partial);
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]?.signal).toBe(signal);
  });

  test.each([
    { cwd: "", prompt: "repair", timeoutMs: 1 },
    { cwd: ".", prompt: "repair", timeoutMs: 1 },
    { cwd: "/isolated/worktree", prompt: " ", timeoutMs: 1 },
    { cwd: "/isolated/worktree", prompt: "repair", timeoutMs: 0 },
    { cwd: "/isolated/worktree", prompt: "repair\u000b", timeoutMs: 1 },
  ])("rejects unsafe input without running", async ({ cwd, prompt, timeoutMs }) => {
    const runner = new FakeRunner();

    await expect(runFixer({ runner, cwd, prompt, timeoutMs })).rejects.toThrow();
    expect(runner.calls).toHaveLength(0);
  });
});

test("registered fixer alone has write tools and its prompt loads from bundled assets", async () => {
  const root = import.meta.dir.replace(/\/test$/, "");
  const registry = loadAgentRegistry();
  expect(registry.fixer.writes).toBe(true);
  expect(registry.fixer.tools).toContain("edit_file");
  expect(registry.fixer.tools).not.toContain("bash");
  expect(registry.fixer.tools).not.toContain("webfetch");
  expect(
    Object.values(registry)
      .filter((agent) => agent.writes)
      .map((agent) => agent.name),
  ).toEqual(["fixer"]);
  for (const name of ["reviewer", "verifier", "gate", "fix-verifier", "classifier"] as const) {
    expect(registry[name].writes).toBe(false);
    expect(registry[name].tools).not.toContain("edit_file");
  }
  expect(await readFile(join(root, "agents/fixer/prompt.md"), "utf8")).toContain("host allowlist");
  expect(fixPrompt).toContain("bounded finding");
});
