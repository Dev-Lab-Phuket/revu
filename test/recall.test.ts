import { expect, test } from "bun:test";
import { ConfigSchema } from "../src/config.ts";
import { buildRecallQueries, recallClientFor, runRecallStage } from "../src/stages/recall.ts";
import type { MatchedRule, ReviewInput } from "../src/types.ts";

test("recall stage builds bounded deterministic file/rule/concept queries", async () => {
  const rules = new Map<string, MatchedRule[]>([
    ["b.ts", [{ rule_id: "r2", path: "**", instructions: "i", source: "s", docs: [] }]],
    ["a.ts", [{ rule_id: "r1", path: "**", instructions: "i", source: "s", docs: [] }]],
  ]);
  const queries = buildRecallQueries(input(), rules);
  expect(queries[0]).toBe("file a.ts rejected accepted fixed");
  expect(queries).toContain("rule r1 rejected accepted fixed");
  expect(queries.some((q) => q.includes("changed a.ts"))).toBe(true);
});

test("large recall queries keep files rules and hunks within client cap", async () => {
  const input = sizedInput(12, 3);
  const queries = buildRecallQueries(input, rulesFor(input.changed_files, 3));
  expect(queries).toHaveLength(8);
  expect(queries.some((q) => q.startsWith("file "))).toBe(true);
  expect(queries.some((q) => q.startsWith("rule "))).toBe(true);
  expect(queries.some((q) => q.startsWith("changed "))).toBe(true);
});

test("run recall sends exact balanced first eight queries deterministically", async () => {
  const input = sizedInput(8, 2);
  const rules = rulesFor(input.changed_files, 2);
  const expected = buildRecallQueries(input, rules);
  let sent: string[] = [];
  await runRecallStage(input, rules, {
    recall: async (queries: string[]) => {
      sent = queries;
      return { status: "ok" as const, hits: [], notes: [] };
    },
  });
  expect(sent).toEqual(expected);
  expect(sent).toEqual(buildRecallQueries(input, rules));
  expect(new Set(sent).size).toBe(sent.length);
  expect(sent).toHaveLength(8);
  expect(sent.some((q) => q.startsWith("file "))).toBe(true);
  expect(sent.some((q) => q.startsWith("rule "))).toBe(true);
  expect(sent.some((q) => q.startsWith("changed "))).toBe(true);
});

test("recall query capacity reallocates when rules are absent", () => {
  const queries = buildRecallQueries(sizedInput(12, 3), new Map());
  expect(queries).toHaveLength(8);
  expect(queries.some((q) => q.startsWith("rule "))).toBe(false);
  expect(queries.some((q) => q.startsWith("file "))).toBe(true);
  expect(queries.some((q) => q.startsWith("changed "))).toBe(true);
});

test("recall stage fail-opens and returns client hits", async () => {
  const ok = await runRecallStage(input(), new Map(), {
    recall: async () => ({
      status: "ok" as const,
      hits: [{ id: "h", text: "t", score: 1, tags: [], source: "review" as const }],
      notes: [],
    }),
  });
  expect(ok?.hits).toHaveLength(1);
  const fail = await runRecallStage(input(), new Map(), {
    recall: async () => {
      throw new Error("down");
    },
  });
  expect(fail?.status).toBe("unavailable");
  expect(fail?.notes[0]).toContain("down");
});

test("recall factory gates dev bank and validates raw repo key", async () => {
  const oldFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (url) => {
    urls.push(String(url));
    return Response.json({ results: [] });
  }) as typeof fetch;
  try {
    const off = recallClientFor(
      ConfigSchema.parse({ hindsight: { recall_dev_bank: false } }),
      "owner/name",
      "opencode::dev",
    );
    await runRecallStage(input(), new Map(), off);
    expect(urls.every((url) => !url.includes("opencode"))).toBe(true);
    expect(urls[0]).not.toContain("opencode");
    urls.length = 0;
    const on = recallClientFor(
      ConfigSchema.parse({ hindsight: { recall_dev_bank: true } }),
      "owner/name",
      "opencode::dev",
    );
    await runRecallStage(input(), new Map(), on);
    expect(
      urls.some(
        (url) =>
          decodeURIComponent(new URL(url).pathname) === "/v1/default/banks/opencode::dev/memories/recall",
      ),
    ).toBe(true);
    expect(recallClientFor(ConfigSchema.parse({}), "owner/name/extra")).toMatchObject({
      status: "unavailable",
    });
    expect(recallClientFor(ConfigSchema.parse({}), "owner")).toMatchObject({ status: "unavailable" });
    expect(recallClientFor(ConfigSchema.parse({}), "own[er]/name")).toMatchObject({ status: "unavailable" });
  } finally {
    globalThis.fetch = oldFetch;
  }
});

function input(): ReviewInput {
  return {
    repo: "/r",
    cwd: "/r",
    mode: "branch",
    base_sha: "b",
    head_sha: "h",
    changed_files: ["b.ts", "a.ts"],
    hunks: [{ file: "a.ts", text: "@@\n-old\n+new", new_start: 1, new_lines: 1, added_lines: [1] }],
  };
}

function sizedInput(files: number, hunks: number): ReviewInput {
  return {
    ...input(),
    changed_files: Array.from({ length: files }, (_, index) => `file-${String(index).padStart(2, "0")}.ts`),
    hunks: Array.from({ length: hunks }, (_, index) => ({
      file: `file-${String(index).padStart(2, "0")}.ts`,
      text: `@@\n-old ${index}\n+new ${index}\u0000`,
      new_start: index + 1,
      new_lines: 1,
      added_lines: [index + 1],
    })),
  };
}

function rulesFor(files: string[], perFile: number): Map<string, MatchedRule[]> {
  return new Map(
    files.map((file, fileIndex) => [
      file,
      Array.from({ length: perFile }, (_, ruleIndex) => ({
        rule_id: `rule-${fileIndex}-${ruleIndex}`,
        path: "**",
        instructions: "i",
        source: "s",
        docs: [],
      })),
    ]),
  );
}
