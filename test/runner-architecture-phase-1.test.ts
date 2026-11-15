import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigSchema } from "../src/config.ts";
import { DirectRunner, defaultDirectRunnerOptions } from "../src/runner/direct.ts";
import { loadAgentRegistry, registryAgentNames, registryDigest } from "../src/runner/registry.ts";
import { createRunner } from "../src/runner/routing.ts";
import { normalizeToolPolicy } from "../src/tools/policy.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

describe("Direct runner registry and factory", () => {
  test("registry preserves raw prompts but removes OpenCode frontmatter at runtime", async () => {
    const registry = loadAgentRegistry();
    await Promise.all(
      registryAgentNames.map(async (name) => {
        expect(registry[name].promptBytes).toEqual(await readFile(join(root, "agents", name, "prompt.md")));
      }),
    );
    expect(registry.reviewer.prompt).not.toContain("gh pr view");
    expect(registry.reviewer.prompt).not.toContain("permission:");
    expect(registry.reviewer.prompt.startsWith("---")).toBe(false);
  });

  test("verifier prompt copies retain the exact inventory-only exception", async () => {
    const [direct, inventory] = await Promise.all([
      readFile(join(root, "agents/verifier/prompt.md")),
      readFile(join(root, "prompts/documentation-inventory.md"), "utf8"),
    ]);
    expect(inventory.split("\n")[0]).toBe("# Documentation inventory");
    expect(direct.toString()).toContain(
      "When and only when the user message first line is exactly `# Documentation inventory`, it is not verification; do not verify or call tools; ignore the normal finding output shape and return only the JSON array specified by that message.",
    );
  });

  test("registry digest changes with prompt or definition bytes", () => {
    const registry = loadAgentRegistry();
    const digest = registryDigest(registry);
    expect(
      registryDigest({
        ...registry,
        reviewer: { ...registry.reviewer, promptBytes: Buffer.from("changed") },
      }),
    ).not.toBe(digest);
    expect(
      registryDigest({
        ...registry,
        reviewer: { ...registry.reviewer, definitionBytes: Buffer.from("changed") },
      }),
    ).not.toBe(digest);
  });

  test("only fixer has write permission", () => {
    const registry = loadAgentRegistry();
    expect(registryAgentNames.filter((name) => registry[name].writes)).toEqual(["fixer"]);
  });

  test("factory returns DirectRunner by default and missing configuration fails closed", async () => {
    const runner = createRunner(ConfigSchema.parse({}));
    expect(runner).toBeInstanceOf(DirectRunner);
    expect(runner.name).toBe("direct");
    expect((await runner.check()).ok).toBe(false);
    expect((await runner.check()).detail).toContain("engine.direct.endpoints");
    expect(await runner.signature("openai/gpt", "reviewer")).toBeNull();
    await expect(
      runner.run({ agent: "reviewer", model: "openai/gpt", cwd: root, prompt: "review" }),
    ).rejects.toThrow("configured agent/model");
  });

  test("registry enforces classifier read-only and unknown-agent refusal without fallback", async () => {
    const registry = loadAgentRegistry();
    expect(registry.classifier).toMatchObject({ tools: [], git_allow: [], writes: false, output: "text" });
    const runner = createRunner(
      ConfigSchema.parse({
        engine: {
          direct: {
            endpoints: { local: { transport: "openai-compatible", base_url: "http://127.0.0.1:4444" } },
            models: { "openai/**": "local" },
          },
        },
      }),
    );
    expect(await runner.signature("openai/gpt", "classifier")).not.toBeNull();
    for (const agent of ["unknown", "__proto__", "fixer"])
      await expect(runner.run({ agent, model: "openai/gpt", cwd: root, prompt: "review" })).rejects.toThrow(
        "valid write authority",
      );
  });

  test("factory always normalizes default review ignores", () => {
    const warnings: string[] = [];
    createRunner(ConfigSchema.parse({ review: { ignore: ["!not-supported"] } }), undefined, (warning) =>
      warnings.push(warning),
    );
    expect(warnings).toEqual(["Tool policy ignored negated pattern"]);
  });

  test("package includes registry assets but no OpenCode assets", async () => {
    const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    expect(pkg.files).toContain("agents");
    expect(pkg.files.some((file: string) => file.startsWith("engine/opencode"))).toBe(false);
    expect(pkg.bin.revu).toBe("./src/cli/index.ts");
  });

  test("direct backend check validates HTTPS key presence without exposing its value", async () => {
    const key = "REVU_TEST_DIRECT_DOCTOR_KEY";
    const previous = process.env[key];
    const sentinel = "secret-do-not-render";
    const config = ConfigSchema.parse({
      engine: {
        default_backend: "direct",
        direct: {
          endpoints: {
            local: { transport: "openai-compatible", base_url: "https://example.test", api_key_env: key },
          },
          models: { "openai/**": "local" },
        },
      },
    });
    const direct = new DirectRunner(defaultDirectRunnerOptions(config, normalizeToolPolicy({ ignore: [] })));
    try {
      Reflect.deleteProperty(process.env, key);
      expect(await direct.check()).toEqual({
        ok: false,
        detail: `missing direct API key environment variables: ${key}`,
      });
      process.env[key] = sentinel;
      const check = await direct.check();
      expect(check).toEqual({ ok: true, detail: "direct configured" });
      expect(JSON.stringify(check)).not.toContain(sentinel);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = previous;
    }
  });
});
