import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TOOL_LAYER_VERSION,
  normalizeToolPolicy,
  offeredTools,
  trustedGitNexusConfig,
} from "../../src/tools/policy.ts";

describe("tool policy", () => {
  test("normalizes immutable ignore policy and emits bounded warnings once per rejected pattern", () => {
    const warnings: string[] = [];
    const input = {
      ignore: [
        " dist/ ",
        "./src\\generated/",
        "a",
        "a",
        "!SECRET_TOKEN",
        "!SECRET_TOKEN",
        "../unsafe",
        "/absolute",
        "C:\\drive",
        "C:drive-relative",
        "[",
      ],
      gitnexus: { launcher: "/launcher", cwd: "/cwd", repo: "/repo" },
    };
    const policy = normalizeToolPolicy(input, (warning) => warnings.push(warning));

    expect(policy.ignore).toEqual(["a", "dist/**", "src/generated/**"]);
    expect(Object.isFrozen(policy)).toBe(true);
    expect(Object.isFrozen(policy.ignore)).toBe(true);
    expect(Object.isFrozen(policy.gitnexus)).toBe(true);
    expect(warnings).toEqual([
      "Tool policy ignored negated pattern",
      "Tool policy ignored unsafe pattern",
      "Tool policy ignored unsafe pattern",
      "Tool policy ignored unsafe pattern",
      "Tool policy ignored unsafe pattern",
      "Tool policy ignored invalid pattern",
    ]);
    expect(warnings.join("\n")).not.toContain("SECRET_TOKEN");

    input.ignore[0] = "changed";
    input.gitnexus.launcher = "changed";
    expect(policy.ignore).toEqual(["a", "dist/**", "src/generated/**"]);
    expect(policy.gitnexus?.launcher).toBe("/launcher");
    expect(TOOL_LAYER_VERSION).toBe(1);
  });

  test("caps warnings for distinct rejected patterns without changing accepted output", () => {
    const input = { ignore: [...Array.from({ length: 50 }, (_, index) => `!invalid-${index}`), "z", "a"] };
    const first: string[] = [];
    const second: string[] = [];

    expect(normalizeToolPolicy(input, (warning) => first.push(warning)).ignore).toEqual(["a", "z"]);
    expect(normalizeToolPolicy(input, (warning) => second.push(warning)).ignore).toEqual(["a", "z"]);
    expect(first).toHaveLength(10);
    expect(second).toEqual(first);
  });

  test("expands GitNexus deterministically and never offers write_file", () => {
    const withoutGitNexus = normalizeToolPolicy({ ignore: [] });
    const withGitNexus = normalizeToolPolicy({
      ignore: [],
      gitnexus: { launcher: "/launcher", cwd: "/cwd", repo: "/repo" },
    });
    const tools = ["read_file", "gitnexus", "write_file", "grep"];

    expect(offeredTools(tools, withoutGitNexus)).toEqual(["read_file", "grep"]);
    expect(offeredTools(tools, withGitNexus)).toEqual([
      "read_file",
      "gitnexus_impact",
      "gitnexus_context",
      "grep",
    ]);
  });

  test("returns only existing regular GitNexus launchers without creating files", async () => {
    const root = await mkdtemp(join(tmpdir(), "revu-policy-"));
    const launcher = join(root, ".gitnexus", "run.cjs");
    try {
      expect(await Bun.file(launcher).exists()).toBe(false);
      expect(trustedGitNexusConfig(root)).toBeUndefined();
      expect(await Bun.file(launcher).exists()).toBe(false);

      await mkdir(join(root, ".gitnexus"));
      await writeFile(launcher, "// launcher");
      expect(trustedGitNexusConfig(root)).toEqual({ launcher, cwd: root, repo: root });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
