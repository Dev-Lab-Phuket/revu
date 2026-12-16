// Capture deterministic preflight exits without reaching a model endpoint.
// Usage: bun parity/local/local_review/preflight.ts <new artifact path>
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const target = process.argv[2];
if (!target) throw new Error("expected a new artifact path");
const source = resolve(import.meta.dir, "../../..");
const scratch = await realpath(await mkdtemp(join(tmpdir(), "revu-local-preflight-")));
const env = {
  PATH: "/usr/bin:/bin", HOME: join(scratch, "home"), XDG_CONFIG_HOME: join(scratch, "config"),
  XDG_DATA_HOME: join(scratch, "data"), XDG_CACHE_HOME: join(scratch, "cache"),
  REVU_STATE_PATH: join(scratch, "state.db"), TMPDIR: join(scratch, "tmp"),
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
  GIT_ALLOW_PROTOCOL: "", LC_ALL: "C", TZ: "UTC",
};
const fixture = join(scratch, "repo");
const config = join(scratch, "fixture.toml");
const unborn = join(scratch, "unborn");
const endpoint = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { calls++; return new Response("preflight dispatched unexpectedly", { status: 500 }); } });
let calls = 0;

async function command(args: string[], cwd: string) {
  const process = Bun.spawn(args, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => process.kill("SIGKILL"), 15000);
  try {
    const [stdout, stderr, status] = await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited]);
    if (process.signalCode) throw new Error(`${args[0]} did not exit normally`);
    return { stdout, stderr, status };
  } finally { clearTimeout(timer); }
}

async function setup(args: string[], cwd: string) {
  const result = await command(args, cwd);
  if (result.status !== 0) throw new Error(result.stderr);
}

function normalize(value: string) {
  return value.replaceAll(scratch, "<sandbox>")
    .replace(/("run_id":")[0-9a-f-]{36}/g, "$1<uuid>")
    .replace(/("ts":")[^"\n]+/g, "$1<timestamp>")
    .replace(/local\/[0-9a-f]{12}/g, "local/<path-hash>");
}

try {
  await Promise.all([env.HOME, env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_CACHE_HOME, env.TMPDIR, fixture, unborn].map(dir => mkdir(dir)));
  const template = await readFile(join(import.meta.dir, "../shared/base.toml"), "utf8");
  await writeFile(config, template.replace("@ENDPOINT@", `http://127.0.0.1:${endpoint.port}/v1`));
  await setup(["/bin/sh", join(import.meta.dir, "../shared/fixture.sh")], fixture);
  await setup(["git", "init", "-q", "-b", "main", "--template="], unborn);
  const specs = [
    ["missing_commit", fixture, ["commit"]],
    ["invalid_severity", fixture, ["changes", "--fail-on", "bogus"]],
    ["unknown_profile", fixture, ["staged", "--profile", "bogus", "--output-format", "stream-json"]],
    ["invalid_format", fixture, ["branch", "--output-format", "bogus"]],
    ["invalid_model", fixture, ["staged", "--model", "invalid"]],
    ["not_repo", scratch, ["branch", "--output-format", "stream-json"]],
    ["unknown_base", fixture, ["branch", "no-such-base", "--output-format", "stream-json"]],
    ["unknown_commit", fixture, ["commit", "no-such-commit", "--output-format", "stream-json"]],
    ["unborn_scan", unborn, ["scan", "--output-format", "stream-json"]],
  ] as const;
  const results = [];
  for (const [name, cwd, args] of specs) {
    const actual = await command([process.execPath, join(source, "src/cli/index.ts"), "--config", config, ...args], cwd);
    if (actual.status !== 1 || calls !== 0) throw new Error(`${name}: expected no-dispatch failure: ${JSON.stringify(actual)}`);
    results.push({ name, args, stdout: normalize(actual.stdout), stderr: normalize(actual.stderr), status: actual.status });
  }
  await setup(["git", "reset", "--hard", "HEAD"], fixture);
  for (const [name, args] of [["empty_index", ["staged"]], ["empty_changes", ["changes"]], ["empty_staged_all", ["staged", "--all"]]] as const) {
    const actual = await command([process.execPath, join(source, "src/cli/index.ts"), "--config", config, ...args, "--output-format", "stream-json"], fixture);
    if (actual.status !== 1 || calls !== 0) throw new Error(`${name}: expected no-dispatch failure: ${JSON.stringify(actual)}`);
    results.push({ name, args, stdout: normalize(actual.stdout), stderr: normalize(actual.stderr), status: actual.status });
  }
  await writeFile(target, `${JSON.stringify(results, null, 2)}\n`, { flag: "wx" });
} finally {
  await endpoint.stop(true);
  await rm(scratch, { recursive: true, force: true });
}
