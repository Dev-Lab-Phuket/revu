import { describe, expect, test } from "bun:test";
import type { ReviewChunk } from "../src/input/chunk.ts";
import type { ResolvedCustomAgent } from "../src/rules/custom-agents.ts";
import { planCustomAgentTasks } from "../src/stages/custom-agent-tasks.ts";

const chunk = (id: string, changed_files: string[]) =>
  ({
    changed_files,
    chunk: { id, index: 0, total: 1, files: changed_files, other_files: [] },
  }) as unknown as ReviewChunk;

const agent = (name: string, include: string[], exclude: string[] = []): ResolvedCustomAgent => ({
  name,
  identity: `custom-agent:${name}`,
  instructions: "review",
  include,
  exclude,
  custom_agents_hash: name,
});

describe("custom agent tasks", () => {
  test("plans matching pairs in chunk and agent order with stable identity and sample", () => {
    const first = chunk("first", [String.raw`./src\first.ts`, "docs/readme.md"]);
    const second = chunk("second", ["src/second.ts"]);
    const source = agent("source", ["src/**"]);
    const firstOnly = agent("first", ["src/first.ts"]);
    const excluded = agent("excluded", ["src/**"], ["src/second.ts"]);

    const tasks = planCustomAgentTasks([first, second], [source, firstOnly, excluded]);

    expect(tasks.map(({ chunk, agent }) => [chunk.chunk.id, agent.name])).toEqual([
      ["first", "source"],
      ["first", "first"],
      ["first", "excluded"],
      ["second", "source"],
    ]);
    expect(tasks.every((task) => task.reviewer === task.agent.identity && task.sample === 0)).toBe(true);
    expect(tasks[0]?.chunk).toBe(first);
    expect(tasks[0]?.agent).toBe(source);
  });

  test("returns no tasks for empty inputs or unmatched paths", () => {
    const unmatched = agent("docs", ["docs/**"]);

    expect(planCustomAgentTasks([], [unmatched])).toEqual([]);
    expect(planCustomAgentTasks([chunk("source", ["src/a.ts"])], [])).toEqual([]);
    expect(planCustomAgentTasks([chunk("source", ["src/a.ts"])], [unmatched])).toEqual([]);
  });
});
