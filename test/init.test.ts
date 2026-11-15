import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import { runInit, runInitRepo } from "../src/cli/init.ts";
import { ConfigSchema, defaultConfigPath, loadConfig, repoRuntimeOverrides } from "../src/config.ts";
import { parseCoderabbitConfig } from "../src/rules/coderabbit.ts";

async function tempHome() {
  return mkdtemp(join(tmpdir(), "revu-init-"));
}

const okGh = async () => ({ code: 0, stdout: "", stderr: "ok" });

const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;

function restoreXdgConfigHome() {
  if (originalXdgConfigHome === undefined) Reflect.deleteProperty(process.env, "XDG_CONFIG_HOME");
  else process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
}

beforeEach(() => {
  Reflect.deleteProperty(process.env, "XDG_CONFIG_HOME");
});

afterEach(restoreXdgConfigHome);
afterAll(restoreXdgConfigHome);

test("init creates only a private Direct template, without an engine directory or secrets", async () => {
  const home = await tempHome();
  try {
    const result = await runInit({ home, run: okGh });
    const path = join(home, ".config/revu/config.toml");
    expect(result.created).toEqual([path]);
    const body = await readFile(path, "utf8");
    expect(body).toContain('# api_key_env = "OPENAI_API_KEY"');
    expect(body).toContain("# [engine.direct.models]");
    expect(body).toContain('# billing = "subscription"');
    expect(body).toContain('# billing = "metered"');
    expect(body).toContain('# "gateway/subscription" = "mycodex"');
    expect(body).toContain('# api_key_env = "NINEROUTER_KEY"');
    const gatewayLines = (body.split("# Optional 9Router")[1]?.split("[context]")[0] ?? "")
      .split("\n")
      .filter((line) => line.startsWith("# "))
      .map((line) => line.slice(2))
      .filter((line) => /^(\[|transport =|base_url =|api_key_env =|billing =|"gateway\/)/.test(line));
    const routeIndex = gatewayLines.indexOf('"gateway/api" = "ninerouter_api"');
    gatewayLines.splice(routeIndex, 0, "[engine.direct.models]");
    const gateway = ConfigSchema.parse(parse(gatewayLines.join("\n"))).engine.direct;
    const apiEndpoint = gateway?.endpoints.ninerouter_api;
    const subscriptionEndpoint = gateway?.endpoints.ninerouter_subscription;
    if (
      apiEndpoint?.transport !== "openai-compatible" ||
      subscriptionEndpoint?.transport !== "openai-compatible"
    )
      throw new Error("gateway examples must use OpenAI-compatible transport");
    expect(apiEndpoint.billing).toBe("metered");
    expect(subscriptionEndpoint.billing).toBe("subscription");
    expect(gateway?.models["gateway/subscription"]).toBe("ninerouter_subscription");
    expect(body).not.toContain('runner = "opencode"');
    expect((await loadConfig(path)).engine.default_backend).toBe("direct");
    const directTemplate = (body.split("# Optional 9Router")[0] ?? "")
      .split("\n")
      .filter((line) =>
        /^# (\[engine\.direct\.(?:endpoints\.api|models)|(?:transport|base_url|api_key_env|prompt_cache_key|reasoning_effort) =|"openai\/)/.test(
          line,
        ),
      )
      .map((line) => line.slice(2))
      .join("\n");
    const configured = ConfigSchema.parse(parse(directTemplate));
    expect(configured.engine.direct?.endpoints.api?.model_map).toEqual({
      "openai/gpt-5.5": "gpt-5.5",
      "openai/gpt-5.4-mini": "gpt-5.4-mini",
      "openai/gpt-5.6-luna": "gpt-5.6-luna",
    });
    expect(configured.engine.direct?.models).toEqual({ "openai/**": "api" });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(home, ".config/revu"))).mode & 0o777).toBe(0o700);
    await expect(lstat(join(home, ".config/revu/opencode"))).rejects.toThrow();
    expect((await readdir(join(home, ".config/revu"))).some((name) => name.endsWith(".tmp"))).toBe(false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("init honors XDG_CONFIG_HOME and explicit config paths", async () => {
  const home = await tempHome();
  try {
    process.env.XDG_CONFIG_HOME = join(home, "xdg");
    const first = await runInit({ home, run: okGh });
    const xdg = defaultConfigPath({ ...process.env, HOME: home });
    expect(first.created).toEqual([xdg]);
    const explicit = join(home, "explicit/config.toml");
    expect((await runInit({ home, configPath: explicit, run: okGh })).created).toEqual([explicit]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("init is idempotent and does not clobber owner configuration", async () => {
  const home = await tempHome();
  try {
    await runInit({ home, run: okGh });
    const path = join(home, ".config/revu/config.toml");
    const body = `${await readFile(path, "utf8")}\n# owner change\n`;
    await writeFile(path, body);
    const result = await runInit({ home, run: okGh });
    expect(result.created).toEqual([]);
    expect(result.existing).toEqual([path]);
    expect(await readFile(path, "utf8")).toBe(body);
    expect(result.refreshed).toEqual([]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("init rejects legacy engine settings without overwriting them", async () => {
  const home = await tempHome();
  try {
    const path = join(home, "config.toml");
    const body = '[engine]\nrunner = "opencode"\n';
    await writeFile(path, body);
    await expect(runInit({ home, configPath: path, run: okGh })).rejects.toThrow("engine.direct.endpoints");
    expect(await readFile(path, "utf8")).toBe(body);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("init rejects a symlinked configuration ancestor", async () => {
  const home = await tempHome();
  try {
    const real = join(home, "real");
    await mkdir(real);
    const link = join(home, "alias");
    await symlink(real, link);
    await expect(runInit({ home, configPath: join(link, "config.toml"), run: okGh })).rejects.toThrow(
      "symlink",
    );
    expect(await readdir(real)).toEqual([]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("init reports gh auth warnings without failing", async () => {
  const home = await tempHome();
  try {
    const result = await runInit({
      home,
      run: async () => ({ code: 1, stdout: "", stderr: "login needed" }),
    });
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual(["gh auth warning: login needed"]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

const repoConfig =
  "$schema: https://raw.githubusercontent.com/Dev-Lab-Phuket/revu/main/docs/revu.schema.json\nrevu: {}\n";

test("existing repository configs keep loading with the prior schema URL", async () => {
  const repo = await tempHome();
  const path = join(repo, ".revu.yaml");
  const body =
    "$schema: https://raw.githubusercontent.com/mattbeedle/revu/main/docs/revu.schema.json\nreviews:\n  path_instructions:\n    - path: src/**\n      instructions: Keep APIs stable\nrevu:\n  nitpicks: false\n";
  try {
    await writeFile(path, body);
    const rules = parseCoderabbitConfig(path, body, "yaml");
    expect(rules.entries).toHaveLength(1);
    expect(rules.entries[0]?.instructions).toBe("Keep APIs stable");
    expect(await repoRuntimeOverrides(repo)).toEqual({ overrides: { nitpicks: false }, diagnostics: [] });
    expect(await readFile(path, "utf8")).toBe(body);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("init --repo shows a minimal diff and atomically creates only .revu.yaml after confirmation", async () => {
  const repo = await tempHome();
  try {
    const output: string[] = [];
    const result = await runInitRepo({
      repo,
      interactive: true,
      confirm: () => true,
      stdout: (line) => output.push(line),
    });
    const config = join(repo, ".revu.yaml");
    expect(result.created).toEqual([config]);
    expect(await readFile(config, "utf8")).toBe(repoConfig);
    expect((await lstat(config)).isSymbolicLink()).toBe(false);
    expect(output.join("\n")).toContain(
      "+$schema: https://raw.githubusercontent.com/Dev-Lab-Phuket/revu/main/docs/revu.schema.json\n+revu: {}",
    );
    await expect(lstat(join(repo, ".coderabbit.yaml"))).rejects.toThrow();
    await expect(lstat(join(repo, ".coderabbit.yml"))).rejects.toThrow();
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("init --repo declines without confirmation or a TTY", async () => {
  const repo = await tempHome();
  try {
    const declined = await runInitRepo({ repo, interactive: true, confirm: () => false });
    expect(declined.warnings).toEqual(["repo init declined"]);
    const nonInteractive = await runInitRepo({
      repo,
      interactive: false,
      confirm: () => {
        throw new Error("must not prompt");
      },
    });
    expect(nonInteractive.warnings).toEqual(["repo init declined"]);
    await expect(lstat(join(repo, ".revu.yaml"))).rejects.toThrow();
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("init --repo rejects revu aliases and CodeRabbit fallbacks without overwrite", async () => {
  const repo = await tempHome();
  try {
    const config = join(repo, ".revu.yaml");
    const revuYml = join(repo, ".revu.yml");
    await writeFile(config, "regular");
    await expect(runInitRepo({ repo, interactive: true, confirm: () => true })).rejects.toThrow(
      "repository config already exists",
    );
    expect(await readFile(config, "utf8")).toBe("regular");
    await unlink(config);
    await writeFile(revuYml, "regular");
    await expect(runInitRepo({ repo, interactive: true, confirm: () => true })).rejects.toThrow(
      "repository config already exists",
    );
    expect(await readFile(revuYml, "utf8")).toBe("regular");
    await unlink(revuYml);
    await symlink(join(repo, "missing"), revuYml);
    await expect(runInitRepo({ repo, interactive: true, confirm: () => true })).rejects.toThrow(
      "repository config already exists",
    );
    expect((await lstat(revuYml)).isSymbolicLink()).toBe(true);
    await unlink(revuYml);
    for (const name of [".coderabbit.yaml", ".coderabbit.yml"]) {
      const fallback = join(repo, name);
      await writeFile(fallback, `${name} bytes`);
      await expect(runInitRepo({ repo, interactive: true, confirm: () => true })).rejects.toThrow(
        "revu rules migrate",
      );
      expect(await readFile(fallback, "utf8")).toBe(`${name} bytes`);
      await unlink(fallback);
    }
    await expect(lstat(config)).rejects.toThrow();
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("init --repo rejects a deterministic creation race without overwrite", async () => {
  const repo = await tempHome();
  try {
    const config = join(repo, ".revu.yaml");
    await expect(
      runInitRepo({
        repo,
        interactive: true,
        confirm: () => true,
        beforeCreate: () => writeFile(config, "racer"),
      }),
    ).rejects.toThrow("repository config already exists");
    expect(await readFile(config, "utf8")).toBe("racer");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("init --repo leaves global config untouched", async () => {
  const home = await tempHome();
  const repo = await tempHome();
  try {
    await runInit({ home, run: okGh });
    const engine = join(home, ".config/revu/config.toml");
    const before = await readFile(engine, "utf8");
    await runInitRepo({ repo, interactive: true, confirm: () => true });
    expect(await readFile(engine, "utf8")).toBe(before);
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
  }
});

test("init --repo rejects aliases created during confirmation without touching fallbacks", async () => {
  for (const name of [".revu.yml", ".coderabbit.yaml", ".coderabbit.yml"]) {
    const repo = await tempHome();
    try {
      const alias = join(repo, name);
      const bytes = `${name} racer`;
      await expect(
        runInitRepo({
          repo,
          interactive: true,
          confirm: () => true,
          beforeCreate: () => writeFile(alias, bytes),
        }),
      ).rejects.toThrow(
        name.startsWith(".coderabbit") ? "revu rules migrate" : "repository config already exists",
      );
      expect(await readFile(alias, "utf8")).toBe(bytes);
      await expect(lstat(join(repo, ".revu.yaml"))).rejects.toThrow();
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }
});
