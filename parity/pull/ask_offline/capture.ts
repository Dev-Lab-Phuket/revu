import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { StateDb } from "../../../src/state/db.ts";

const root = resolve(import.meta.dir, "../../..");
const pinned = ["src", "test", "agents", "prompts", "package.json", "bun.lock", "bunfig.toml", "tsconfig.json"];
const git = (args: string[]) => Bun.spawnSync(["git", ...args], { cwd: root });
assert.equal(git(["diff", "--quiet", "9edfdfb", "--", ...pinned]).exitCode, 0);
assert.equal(git(["ls-files", "--others", "--exclude-standard", "--", ...pinned]).stdout.length, 0);

const vectors = JSON.parse(await readFile(join(import.meta.dir, "scenarios.json"), "utf8"));
const bounds = JSON.parse(await readFile(join(import.meta.dir, "bounds.json"), "utf8"));
const materialize = (name: string) => {
  if (!bounds[name]) return undefined;
  const { answer, citations } = bounds[name];
  return JSON.stringify({ answer: typeof answer === "string" ? answer : answer.repeat.repeat(answer.count) + answer.suffix, citations })
    .replace(/<deep(\d+)>/g, (_, size) => `${"./".repeat(509)}deep${"x".repeat(Number(size) - 18)}`)
    .replace(/<emoji(\d+)>/g, (_, size) => "😀".repeat(Number(size)));
};
const captures: Record<string, unknown> = {};
for (const { name, scenario, format, model, response, requests: expectedRequests, exit } of vectors) {
  const box = await realpath(await mkdtemp(join(tmpdir(), "revu-ask-offline-")));
  const requests: unknown[] = [];
  const pending = new Set<ReturnType<typeof setTimeout>>();
  const repo = join(box, "repo");
  const dest = join(box, "home");
  const statePath = join(dest, "state.db");
  let cancel = () => { throw new Error("Ask child has not started"); };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    assert.equal(new URL(req.url).pathname, "/v1/chat/completions");
    requests.push(await req.json());
    if (scenario === "timeout") {
      if (requests.length === 1) await new Promise<void>((done) => {
        const timer = setTimeout(() => { pending.delete(timer); done(); }, 4000);
        pending.add(timer);
      });
      return new Response("fixture timeout finalizer failure", { status: 400 });
    }
    if (scenario === "abort" && requests.length === 2) {
      cancel();
      await new Promise<void>((done) => {
        const timer = setTimeout(() => { pending.delete(timer); done(); }, 4000);
        pending.add(timer);
      });
    }
    if (scenario === "receipt") {
      const db = new Database(statePath);
      try {
        db.exec("CREATE TRIGGER deny_ask_completed BEFORE UPDATE ON runs WHEN new.status='completed' BEGIN SELECT RAISE(ABORT, 'fixture completion receipt failure'); END;");
      } finally { db.close(); }
    }
    if (scenario === "cleanup") await rm(join(repo, ".git"), { recursive: true });
    const choice = scenario === "abort" ? {
      message: { content: null, tool_calls: [{ id: "read", type: "function", function: { name: "read_file", arguments: '{"path":"source.txt"}' } }] }, finish_reason: "tool_calls",
    } : { message: { content: response ?? materialize(name) }, finish_reason: "stop" };
    return Response.json({ choices: [choice],
      usage: { prompt_tokens: 10, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 2 }, completion_tokens_details: { reasoning_tokens: 1 } } });
  } });
  try {
    await mkdir(repo);
    await mkdir(dest);
    const env = { HOME: dest, TMPDIR: dest, XDG_CONFIG_HOME: dest, XDG_DATA_HOME: dest, REVU_STATE_PATH: statePath, PATH: "/usr/bin:/bin" };
    const executable = process.argv[2] === "--rust" ? [process.argv[3] ?? join(root, "target/debug/revu")] : [process.execPath, join(root, "src/cli/index.ts")];
    const proc = Bun.spawn(["/bin/sh", join(import.meta.dir, "run.sh"), import.meta.dir, String(server.port), format, scenario, model, ...executable], { cwd: repo, env, stdout: "pipe", stderr: "pipe" });
    cancel = () => proc.kill("SIGINT");
    const timeout = setTimeout(() => proc.kill("SIGKILL"), 15_000);
    const [status, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    clearTimeout(timeout);
    assert.equal(status, exit, `${name}: ${stdout}${stderr}`);
    assert.equal(requests.length, expectedRequests, name);
    const artifact = async (file: string) => readFile(join(dest, file), "utf8").catch((e) => {
      if (e.code === "ENOENT") return "";
      throw e;
    });
    assert.equal(await artifact("unexpected"), "", name);
    const trace = await artifact("worktrees");
    const reads = await artifact("reads");
    assert.equal((trace.match(/\bworktree add\b/g) ?? []).length,
      Number(reads.includes("pr view") && scenario !== "unavailable"), name);
    assert.equal(await readFile(join(repo, "source.txt"), "utf8"), "dirty caller contents\n", name);
    if (scenario !== "cleanup") assert.equal(gitIn(repo, env, ["worktree", "list", "--porcelain"]).split("worktree ").length - 1, 1, name);
    const fixture = JSON.parse(await artifact("pr.json"));
    const normalize = (s: string) => s.replaceAll(repo, "<repo>")
      .replaceAll(fixture.baseRefOid, "<base>").replaceAll(fixture.headRefOid, "<head>")
      .replace(/(?:SQLite failure: )?fixture completion receipt failure/g, "fixture completion receipt failure")
      .replace(/"run_id":"[0-9a-f-]{36}"/g, '"run_id":"<run-id>"')
      .replace(/"ts":"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z"/g, '"ts":"<timestamp>"');
    const result = format !== "text" && stdout ? JSON.parse(stdout) : undefined;
    const keys = ["mode", "profile", "pr", "status", "planned", "completed", "successful", "failed", "tokens_est", "tokens_input", "tokens_cache_read", "tokens_cache_write", "tokens_output", "tokens_reasoning", "cost_usd", "cost_complete", "pid", "stage_attempts_json", "cost_components_json", "model_stats_json"] as const;
    const receipt = await Bun.file(statePath).exists() ? await (async () => {
      const state = await StateDb.open(statePath);
      try {
        const id = result?.run_id ?? state.listRuns().find((row) => row.mode === "ask")?.id;
        const row = id ? state.getRun(id) : undefined;
        assert.ok(row, name);
        return Object.fromEntries(keys.map((key) => [key, key.endsWith("_json") && row[key] ? JSON.parse(row[key]) : row[key]]));
      } finally { state.close(); }
    })() : null;
    if (scenario === "abort" && process.argv[2] === "--rust") {
      const readBack = Bun.spawnSync([process.execPath, join(import.meta.dir, "reverse.ts"), statePath], { env });
      assert.equal(readBack.exitCode, 0, readBack.stderr.toString());
    }
    captures[name] = { stdout: normalize(stdout), stderr: normalize(stderr), exit: status,
      reads: await artifact("reads"), receipt, requests: requests.map((req) => JSON.parse(normalize(JSON.stringify(req)))) };
  } finally {
    server.stop(true);
    for (const timer of pending) clearTimeout(timer);
    await rm(box, { recursive: true, force: true });
  }
}
if (process.argv[2] === "--rust") {
  const expected = JSON.parse(await readFile(join(root, "crates/revu/tests/golden/ask_offline/captures.json"), "utf8"));
  const names = Object.keys(captures);
  for (const name of names) {
    const got = captures[name] as typeof expected[string];
    assert.equal(got.stdout, expected[name].stdout, name);
    assert.equal(got.stderr, expected[name].stderr, name);
    assert.deepEqual(got.receipt, expected[name].receipt, name);
    assert.equal(got.reads, expected[name].reads.replace("pr checkout\n", ""), name);
    for (const [i, req] of got.requests.entries()) {
      const prior = expected[name].requests[i];
      assert.equal(req.model, prior.model, name);
      assert.deepEqual(req.tools, prior.tools, name);
      assert.deepEqual(req.messages.slice(0, 2), prior.messages.slice(0, 2), name);
    }
  }
} else {
  await writeFile(join(root, "crates/revu/tests/golden/ask_offline/captures.json"), `${JSON.stringify(captures, null, 2)}\n`);
}

function gitIn(cwd: string, env: Record<string, string>, args: string[]) {
  const result = Bun.spawnSync(["/usr/bin/git", ...args], { cwd, env });
  assert.equal(result.exitCode, 0, result.stderr.toString());
  return result.stdout.toString();
}
