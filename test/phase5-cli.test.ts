import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { executablePath } from "../src/cli/index.ts";
import { CHUNK_CACHE_FORMAT_VERSION, type CachedGroup } from "../src/input/chunk-cache.ts";
import { documentationPolicyDigest } from "../src/stages/documentation.ts";
import { StateDb } from "../src/state/db.ts";
import { testChildEnv } from "./helpers/isolation.ts";

test("poll CLI rejects mutually exclusive modes before launchd", async () => {
  const result = await cli(["poll", "--once", "--install"]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("choose only one poll mode");
});

test("launchd resolves the running executable path", async () => {
  expect(await executablePath()).toBe(await realpath(process.execPath));
});

test("doctor CLI documents the explicit documentation probe", async () => {
  const result = await cli(["doctor", "--help"]);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("--documentation-probe");
});

test("init help documents opt-in documentation", async () => {
  const result = await cli(["init", "--help"]);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("documentation.enabled = true and packages");
});

test("CLI rejects empty/invalid profile names at boundary", async () => {
  const bad = await cli(["pr", "1", "--profile", "bad.name"]);
  expect(bad.code).toBe(1);
  expect(bad.stderr).toContain("profile name must match");

  const empty = await cli(["pr", "1", "--profile", ""]);
  expect(empty.code).toBe(1);
  expect(empty.stderr).toContain("profile name must match");
});

test("poll CLI once prints diagnostics once and exits failed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-cli-"));
  try {
    const cfg = join(dir, "config.toml");
    await writeFile(
      cfg,
      `[[repos]]
path = ${JSON.stringify(dir)}
poll = true
hindsight = { enabled = false }
`,
    );
    const result = await cli(["--config", cfg, "poll", "--once"], { HOME: dir, PATH: "" });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr.match(/\[revu poll]/g)).toHaveLength(1);
    expect(result.stderr).toContain("[revu poll] repo * list:");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("poll CLI once clean result stays quiet and exits zero", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-cli-"));
  try {
    const cfg = join(dir, "config.toml");
    await writeFile(
      cfg,
      'github = { auth = "app", app_id = 1 }\nrepos = []\nhindsight = { enabled = false }\n',
    );
    const result = await cli(["--config", cfg, "poll", "--once"], { HOME: dir });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("doctor CLI exposes the model probe flag in help", async () => {
  const result = await cli(["doctor", "--help"]);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("--model-probe <provider/model>");
});

test("doctor CLI rejects a missing model probe value before doctor launch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-cli-"));
  try {
    const bin = join(dir, "bin");
    const sentinel = join(dir, "opencode-ran");
    await mkdir(bin);
    await writeFile(join(bin, "opencode"), '#!/bin/sh\ntouch "$REVU_PROBE_SENTINEL"\n');
    await chmod(join(bin, "opencode"), 0o755);
    const result = await cli(["doctor", "--model-probe"], {
      PATH: bin,
      REVU_PROBE_SENTINEL: sentinel,
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("argument missing");
    expect(await Bun.file(sentinel).exists()).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor CLI rejects an invalid model probe without invoking OpenCode", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-cli-"));
  try {
    const bin = join(dir, "bin");
    const cfg = join(dir, "config.toml");
    const sentinel = join(dir, "opencode-ran");
    await mkdir(bin);
    await writeFile(cfg, "repos = []\nhindsight = { enabled = false }\n");
    await writeFile(join(bin, "opencode"), '#!/bin/sh\ntouch "$REVU_PROBE_SENTINEL"\n');
    await chmod(join(bin, "opencode"), 0o755);
    const result = await cli(["--config", cfg, "doctor", "--model-probe", "invalid"], {
      PATH: bin,
      REVU_PROBE_SENTINEL: sentinel,
    });
    expect(result.code).toBe(1);
    expect([result.stdout, result.stderr].join("\n")).toContain("invalid model: invalid");
    expect(await Bun.file(sentinel).exists()).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor CLI prints structured checks and exits fail on required failures", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-cli-"));
  try {
    const cfg = join(dir, "config.toml");
    await writeFile(cfg, "repos = []\nhindsight = { enabled = false }\n");
    const result = await cli(["--config", cfg, "doctor"], { HOME: dir, PATH: "" });
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("[fail] gh:");
    expect(result.stdout).not.toContain("model-probe");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("learnings edit CLI forwards and persists --rule", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-learning-cli-"));
  try {
    for (const args of [["init"], ["remote", "add", "origin", "https://github.com/owner/repo.git"]])
      expect(Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode).toBe(0);
    const cfg = join(repo, "config.toml");
    await mkdir(join(repo, ".revu"));
    await writeFile(cfg, `[[repos]]\npath = "${repo}"\nlearnings = "repo"\n[hindsight]\nenabled = false\n`);
    await writeFile(
      join(repo, ".revu", "learnings.yaml"),
      "- id: L-0001\n  kind: rule\n  scope: rule\n  pattern: src/**\n  rule_id: old-rule\n  statement: old statement\n  source: { pr: 1, thread: t, author: teacher }\n  hits: 0\n  last_hit: null\n  created: 2026-01-01T00:00:00.000Z\n",
    );
    const result = await cli([
      "--config",
      cfg,
      "learnings",
      "edit",
      "L-0001",
      "--repo",
      repo,
      "--statement",
      "new statement",
      "--scope",
      "rule",
      "--pattern",
      "src/**",
      "--rule",
      "new-rule",
    ]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Updated learning L-0001");
    expect(await readFile(join(repo, ".revu", "learnings.yaml"), "utf8")).toContain("rule_id: new-rule");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("poll and feedback CLI accept Anthropic models before command execution", async () => {
  const missing = join(tmpdir(), `revu-missing-config-${randomUUID()}.toml`);
  for (const { args, code } of [
    { args: ["--config", missing, "poll", "--once", "--model", "classifier=anthropic/claude"], code: 0 },
    { args: ["--config", missing, "feedback", "1", "--model", "classifier=anthropic/claude"], code: 1 },
  ]) {
    const result = await cli(args);
    expect(result.code).toBe(code);
    expect(result.stderr).not.toContain("invalid model");
  }
});

async function cli(args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawn([process.argv[0] ?? "bun", "src/cli/index.ts", ...args], {
    cwd: new URL("..", import.meta.url).pathname,
    env: testChildEnv(env),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

const cachedGroup = (): CachedGroup => {
  const policyDigest = documentationPolicyDigest();
  return {
    version: CHUNK_CACHE_FORMAT_VERSION,
    sample_count: 1,
    candidates: [],
    documentation: {
      policy_digest: policyDigest,
      inventory_prompt_digest: policyDigest,
      task_ids: ["task-0"],
      zero_candidates: true,
      candidates: [],
    },
  };
};

async function putCachedResult(
  path: string,
  repo: string,
  key: string,
  createdAt = new Date().toISOString(),
) {
  const state = await StateDb.open(path);
  try {
    state.putVerifiedChunkResult({
      chunk_key: key,
      repo,
      run_id: "run",
      created_at: createdAt,
      group: cachedGroup(),
      usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
    });
  } finally {
    state.close();
  }
}

test("cache clear scopes to the normalized repository", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-cache-cli-"));
  try {
    const statePath = join(dir, "state.db");
    const repoPath = join(dir, "repo");
    await mkdir(repoPath);
    const repo = `local/${createHash("sha1")
      .update(await realpath(repoPath))
      .digest("hex")
      .slice(0, 12)}`;
    await putCachedResult(statePath, repo, "a".repeat(64));
    await putCachedResult(statePath, "other/repo", "b".repeat(64));
    const result = await cli(["cache", "clear", "--repo", repoPath], { REVU_STATE_PATH: statePath });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("cleared 1 cached result");
    const state = await StateDb.open(statePath);
    try {
      expect(state.clearChunkResults(repo)).toBe(0);
      expect(state.clearChunkResults("other/repo")).toBe(1);
    } finally {
      state.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cache clear without a repository clears all results", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-cache-cli-"));
  try {
    const statePath = join(dir, "state.db");
    await putCachedResult(statePath, "owner/one", "c".repeat(64));
    await putCachedResult(statePath, "owner/two", "d".repeat(64));
    const result = await cli(["cache", "clear"], { REVU_STATE_PATH: statePath });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("cleared 2 cached results");
    const state = await StateDb.open(statePath);
    try {
      expect(state.clearChunkResults()).toBe(0);
    } finally {
      state.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cache clear rejects empty repository scopes without clearing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-cache-cli-"));
  try {
    const statePath = join(dir, "state.db");
    await putCachedResult(statePath, "owner/one", "e".repeat(64));
    await putCachedResult(statePath, "owner/two", "f".repeat(64));
    for (const repo of ["", "   "]) {
      const result = await cli(["cache", "clear", "--repo", repo], { REVU_STATE_PATH: statePath });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("--repo must not be empty");
    }
    const state = await StateDb.open(statePath);
    try {
      expect(state.clearChunkResults()).toBe(2);
    } finally {
      state.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cache clear rejects invalid state overrides without fallback", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-cache-cli-"));
  try {
    const fallback = join(dir, ".local", "state", "revu", "state.db");
    await putCachedResult(fallback, "owner/repo", "e".repeat(64));
    const result = await cli(["cache", "clear"], { HOME: dir, REVU_STATE_PATH: "relative.db" });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("REVU_STATE_PATH must be an absolute file path");
    const state = await StateDb.open(fallback);
    try {
      expect(state.clearChunkResults()).toBe(1);
    } finally {
      state.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Commander parses cache-control argv", () => {
  for (const [argv, fresh, cache] of [
    [[], undefined, true],
    [["--fresh"], true, true],
    [["--no-cache"], undefined, false],
    [["--fresh", "--no-cache"], true, false],
  ] satisfies Array<[string[], boolean | undefined, boolean]>) {
    const command = new Command().option("--fresh").option("--no-cache");
    command.parse(["bun", "revu", ...argv]);
    expect(command.opts()).toEqual({ fresh, cache });
  }
});

test("CLI uses the effective TUI flag for non-TTY review options", async () => {
  const source = await Bun.file(new URL("../src/cli/index.ts", import.meta.url)).text();
  expect(source.match(/const tui = opts\.tui === true && process\.stdout\.isTTY;/g)).toHaveLength(4);
  expect(source).not.toContain('outputFormat: opts.tui ? "text" : outputFormat');
  expect(source).not.toContain("opts.tui && process.stdout.isTTY ? false : opts.post");
  expect(source).toContain("if ((opts.fixPrompt || tui) && !opts.dryRun)");
  const doctor = await Bun.file(new URL("../src/cli/doctor.ts", import.meta.url)).text();
  expect(doctor).toContain("toolReadBudget: Math.max(0, maxTurns - 5)");
});

test("cache flags forward unchanged", async () => {
  const source = await Bun.file(new URL("../src/cli/index.ts", import.meta.url)).text();
  for (const command of ["branch [ref]", "staged", "commit <ref>", "changes", "pr <number>"]) {
    const start = source.indexOf(`.command(\"${command}\")`);
    expect(start).toBeGreaterThanOrEqual(0);
    const next = source.indexOf(".command(", start + 1);
    const section = source.slice(start, next === -1 ? source.length : next);
    expect(section).toContain('.option("--fresh", "skip cached chunk results")');
    expect(section).toContain('.option("--no-cache", "disable chunk cache reads and writes")');
    expect(section).toContain("fresh: opts.fresh");
    expect(section).toContain("noCache: opts.cache === false");
  }
  expect(source).toContain('mode: opts.all ? "changes" : "staged"');
  expect(source.match(/fresh: opts\.fresh/g)).toHaveLength(6);
  expect(source.match(/noCache: opts\.cache === false/g)).toHaveLength(5);
  expect(source).not.toContain("opts.noCache");

  const [branch, staged, commit, changes, pr] = await Promise.all([
    cli(["branch", "--help"]),
    cli(["staged", "--help"]),
    cli(["commit", "HEAD", "--help"]),
    cli(["changes", "--help"]),
    cli(["pr", "1", "--help"]),
  ]);
  for (const result of [branch, staged, commit, changes, pr]) {
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("--fresh");
    expect(result.stdout).toContain("--no-cache");
  }

  const fixcheckSource = await Bun.file(new URL("../src/stages/fixcheck.ts", import.meta.url)).text();
  for (const value of [fixcheckSource]) {
    expect(value).not.toContain("./local-cache.ts");
    expect(value).not.toContain("getChunkResult");
    expect(value).not.toContain("putVerifiedChunkResult");
  }
});
