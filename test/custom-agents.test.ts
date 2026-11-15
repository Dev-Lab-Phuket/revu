import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CustomAgent } from "../src/config.ts";
import {
  CUSTOM_AGENT_MAX_CODE_POINTS,
  matchesCustomAgent,
  resolveCustomAgents,
} from "../src/rules/custom-agents.ts";

const root = () => mkdtemp(join(tmpdir(), "revu-custom-agent-"));
const codes = (result: Awaited<ReturnType<typeof resolveCustomAgents>>) =>
  result.diagnostics.map((item) => item.code);

describe("custom agents", () => {
  test("resolves bounded files, in-root ..names, and unlimited agents", async () => {
    const dir = await root();
    await writeFile(join(dir, "agent.md"), "file instructions");
    await writeFile(join(dir, "..notes"), "in root");
    const agents = [
      { name: "Inline", instructions: "inline", include: [" src/** "], exclude: ["src/vendor/**"] },
      { name: "File", file: "agent.md" },
      { name: "Notes", file: "..notes" },
      ...Array.from({ length: 6 }, (_, index) => ({ name: `a${index}`, instructions: "same" })),
    ];
    const result = await resolveCustomAgents(agents, dir);
    expect(result.diagnostics).toEqual([]);
    expect(result.agents).toHaveLength(9);
    expect(result.agents.map((agent) => agent.instructions).slice(0, 3)).toEqual([
      "inline",
      "file instructions",
      "in root",
    ]);
  });

  test("keeps identity separate from canonical custom-agent hash", async () => {
    const dir = await root();
    const resolve = (agent: CustomAgent) => resolveCustomAgents([agent], dir);
    const [base] = (await resolve({ name: " Agent ", instructions: "one", include: ["b/**", "a/**"] }))
      .agents;
    const [text] = (await resolve({ name: "agent", instructions: "two", include: ["a/**", "b/**"] })).agents;
    const [glob] = (await resolve({ name: "agent", instructions: "one", include: ["c/**"] })).agents;
    const [exclude] = (
      await resolve({ name: "agent", instructions: "one", include: ["a/**", "b/**"], exclude: ["x/**"] })
    ).agents;
    const [name] = (await resolve({ name: "other", instructions: "one", include: ["a/**", "b/**"] })).agents;
    expect(base?.identity).toMatch(/^custom-agent:(?!agents:)[a-f0-9]{64}$/);
    expect(base?.identity).toBe(text?.identity);
    expect(base?.identity).toBe(glob?.identity);
    expect(base?.custom_agents_hash).not.toBe(text?.custom_agents_hash);
    expect(base?.custom_agents_hash).not.toBe(glob?.custom_agents_hash);
    expect(base?.custom_agents_hash).not.toBe(exclude?.custom_agents_hash);
    expect(base?.custom_agents_hash).not.toBe(name?.custom_agents_hash);
    expect(base?.custom_agents_hash).toBe(
      (await resolve({ name: "agent", instructions: "one", include: ["a/**", "b/**"] })).agents[0]
        ?.custom_agents_hash,
    );
  });

  test("canonicalizes harmless leading-dot glob prefixes for matching and hashing", async () => {
    const dir = await root();
    const resolve = (include: string[], exclude: string[] = []) =>
      resolveCustomAgents([{ name: "agent", instructions: "one", include, exclude }], dir);
    const [canonical] = (await resolve(["src/**"], ["src/private/**"])).agents;
    const [dot] = (await resolve(["././src/**"], ["./src/private/**"])).agents;
    const [slash] = (await resolve([String.raw`.\src\**`], [String.raw`.\src\private\**`])).agents;
    expect(dot?.include).toEqual(["src/**"]);
    expect(dot?.exclude).toEqual(["src/private/**"]);
    expect(dot && matchesCustomAgent(dot, ["src/x.ts"])).toBe(true);
    expect(dot?.custom_agents_hash).toBe(canonical?.custom_agents_hash);
    expect(slash?.custom_agents_hash).toBe(canonical?.custom_agents_hash);
    expect(dot?.identity).toBe(canonical?.identity);
  });

  test("matches normalized relative paths; empty inclusion includes all; exclusion wins", async () => {
    const [agent] = (
      await resolveCustomAgents([{ name: "All", instructions: "x", exclude: ["private/**"] }], await root())
    ).agents;
    expect(agent && matchesCustomAgent(agent, [String.raw`./src\a.ts`])).toBe(true);
    expect(agent && matchesCustomAgent(agent, ["private/a.ts", "../unsafe.ts", "/unsafe.ts"])).toBe(false);
  });

  test("isolates unsafe, nonregular, missing, binary, and invalid files", async () => {
    const dir = await root();
    const outside = await root();
    await mkdir(join(dir, "folder"));
    await mkdir(join(outside, "parent"));
    await writeFile(join(outside, "parent", "agent.md"), "outside");
    await writeFile(join(dir, "nul"), Buffer.from([65, 0]));
    await writeFile(join(dir, "invalid"), Buffer.from([0xc3]));
    await symlink(join(outside, "parent", "agent.md"), join(dir, "direct"));
    await symlink(join(outside, "parent"), join(dir, "parent"));
    const result = await resolveCustomAgents(
      [
        { name: "good", instructions: "ok" },
        { name: "absolute", file: "/tmp/nope" } as CustomAgent,
        { name: "traversal", file: "../nope" } as CustomAgent,
        { name: "missing", file: "missing" },
        { name: "nul", file: "nul" },
        { name: "invalid", file: "invalid" },
        { name: "dir", file: "folder" },
        { name: "direct", file: "direct" },
        { name: "parent", file: "parent/agent.md" },
      ],
      dir,
    );
    expect(result.agents.map((agent) => agent.name)).toEqual(["good"]);
    expect(codes(result)).toEqual([
      "file-unsafe",
      "file-unsafe",
      "file-missing",
      "file-binary",
      "file-invalid-utf8",
      "file-nonregular",
      "file-unsafe",
      "file-unsafe",
    ]);
  });

  test("reports unreadable files when platform permissions enforce them", async () => {
    if (process.platform === "win32") return;
    const dir = await root();
    await writeFile(join(dir, "unreadable"), "x");
    await chmod(join(dir, "unreadable"), 0);
    const result = await resolveCustomAgents([{ name: "nope", file: "unreadable" }], dir);
    await chmod(join(dir, "unreadable"), 0o600);
    expect(codes(result)).toContain("file-unreadable");
  });

  test("bounds Unicode files before allocation without invalidating a cut tail", async () => {
    const dir = await root();
    await writeFile(join(dir, "exact"), "😀".repeat(CUSTOM_AGENT_MAX_CODE_POINTS));
    await writeFile(join(dir, "astral"), "😀".repeat(CUSTOM_AGENT_MAX_CODE_POINTS + 1));
    await writeFile(join(dir, "cut"), `${"😀".repeat(CUSTOM_AGENT_MAX_CODE_POINTS)}€€`);
    await writeFile(join(dir, "large"), "x".repeat(CUSTOM_AGENT_MAX_CODE_POINTS * 10));
    const result = await resolveCustomAgents(
      [
        { name: "exact", file: "exact" },
        { name: "astral", file: "astral" },
        { name: "cut", file: "cut" },
        { name: "large", file: "large" },
      ],
      dir,
    );
    expect(Array.from(result.agents[0]?.instructions ?? "")).toHaveLength(CUSTOM_AGENT_MAX_CODE_POINTS);
    expect(codes(result)).toEqual([
      "instructions-truncated",
      "instructions-truncated",
      "instructions-truncated",
    ]);
    expect(codes(result)).not.toContain("file-invalid-utf8");
  });

  test("skips empty instructions without blocking later agents", async () => {
    const result = await resolveCustomAgents(
      [
        { name: "empty", instructions: "" },
        { name: "good", instructions: "ok" },
      ],
      await root(),
    );
    expect(result.agents.map((agent) => agent.name)).toEqual(["good"]);
    expect(codes(result)).toEqual(["instructions-empty"]);
  });

  test("empty agent declarations do not require a reviewed root", async () => {
    await expect(resolveCustomAgents([], "/missing/revu-reviewed-root")).resolves.toEqual({
      agents: [],
      diagnostics: [],
    });
  });
});
