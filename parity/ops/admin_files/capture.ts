// Capture the Git-backed command cases from the unchanged TypeScript runtime.
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const project = resolve(import.meta.dir, "../../..");
const sandbox = await realpath(await mkdtemp(join(tmpdir(), "revu-admin-files-")));
const source =
  "reviews:\n  path_filters:\n    - '!skip/**'\n  path_instructions:\n    - path: src/a.ts\n      instructions: Keep APIs stable\n";
const learning =
  "- id: L-0001\n  kind: rule\n  scope: rule\n  pattern: src/a.ts\n  rule_id: coderabbit:src/a.ts#keep-apis-stable\n  statement: Keep it\n  source: { pr: 1, thread: t, author: me }\n  hits: 0\n  last_hit: null\n  created: 2026-01-01\n";
const outputs: Record<string, unknown> = {};
try {
  for (const [name, args] of [
    ["rules", ["rules", "plain.ts", "skip/x.ts", "src/a.ts", "./src/a.ts"]],
    ["rules-shadowed", ["rules", "plain.ts", "skip/x.ts", "src/a.ts", "./src/a.ts"]],
    ["migrate-abort", ["rules", "migrate", "--dir", "."]],
    ["migrate-apply", ["rules", "migrate", "--yes"]],
    ["migrate-learning", ["rules", "migrate", "--yes"]],
    ["init-auth-warning", ["init"]],
  ] as const) {
    const cwd = join(sandbox, name, "repo");
    const home = join(sandbox, name, "home");
    const bin = join(sandbox, name, "bin");
    for (const dir of [cwd, home, bin]) await mkdir(dir, { recursive: true });
    const env = {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: home,
      XDG_CONFIG_HOME: home,
      XDG_DATA_HOME: home,
      TMPDIR: home,
      REVU_STATE_PATH: join(home, "unusable", "state.db"),
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ALLOW_PROTOCOL: "",
    };
    await writeFile(join(home, "unusable"), "not a directory\n");
    const gh = join(bin, "gh");
    await writeFile(gh, "#!/bin/sh\nprintf 'synthetic auth failure\\n' >&2\nexit 1\n");
    await chmod(gh, 0o700);
    if (name !== "init-auth-warning") {
      for (const [path, contents] of [
        [".coderabbit.yaml", source],
        ["src/a.ts", ""],
        ["skip/x.ts", ""],
        ["plain.ts", ""],
      ]) {
        await mkdir(dirname(join(cwd, path)), { recursive: true });
        await writeFile(join(cwd, path), contents);
      }
      if (name === "rules-shadowed") await writeFile(join(cwd, ".revu.yaml"), source);
      for (const command of [
        ["init", "-q"],
        ["remote", "add", "origin", "https://github.com/test/revu.git"],
        ["add", "."],
        ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture"],
      ]) {
        const result = Bun.spawnSync(["git", ...command], { cwd, env });
        if (result.exitCode) throw new Error(result.stderr.toString());
      }
    }
    if (name === "migrate-learning") {
      await mkdir(join(home, "revu", "learnings"), { recursive: true });
      await writeFile(join(home, "revu", "learnings", "test~revu.yaml"), learning);
    }
    const result = Bun.spawnSync([process.execPath, "run", join(project, "src/cli/index.ts"), ...args], {
      cwd,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5000,
    });
    if (result.signalCode) throw new Error(`reference command killed: ${name} (${result.signalCode})`);
    const normalize = (value: string) => value.replaceAll(cwd, "<repo>").replaceAll(home, "<home>");
    const files: Record<string, string | null> = {};
    const paths =
      name === "init-auth-warning"
        ? ["<home>/revu/config.toml"]
        : [
            "<repo>/.coderabbit.yaml",
            "<repo>/.revu.yaml",
            "<repo>/.revu/rules-migrate-v1.json",
            "<home>/revu/learnings/test~revu.yaml",
          ];
    for (const path of paths) {
      const actual = path.replace("<repo>", cwd).replace("<home>", home);
      files[path] = await readFile(actual, "utf8").then(normalize, (error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
    }
    outputs[name] = {
      status: result.exitCode,
      stdout: normalize(result.stdout.toString()),
      stderr: normalize(result.stderr.toString()),
      files,
    };
  }
  await writeFile(join(import.meta.dir, "reference.json"), `${JSON.stringify(outputs, null, 2)}\n`);
} finally {
  await rm(sandbox, { recursive: true, force: true });
}
