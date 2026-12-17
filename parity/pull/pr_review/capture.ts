import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../../..");
const pinned = ["src", "test", "agents", "prompts", "package.json", "bun.lock", "bunfig.toml", "tsconfig.json"];
const git = (args: string[]) => Bun.spawnSync(["git", ...args], { cwd: root });
assert.equal(git(["diff", "--quiet", "9edfdfb", "--", ...pinned]).exitCode, 0);
assert.equal(git(["ls-files", "--others", "--exclude-standard", "--", ...pinned]).stdout.length, 0);
const lens = "<!-- lenses -->\ncontracts: checked, none\nlifecycle: checked, none\nerror flow: checked, none\nplaceholders/drift: checked, none\npersistence: checked, none\nconcurrency/ordering: checked, none\ninputs and boundaries: checked, none\n<!-- /lenses -->\n```json\n[]\n```";
const cases = [
  { name: "text", scenario: "normal", args: ["7", "--dry-run", "--quiet"], requests: 1, status: 0 },
  { name: "fix-prompt", scenario: "normal", args: ["7", "--dry-run", "--fix-prompt", "--quiet"], requests: 1, status: 0 },
  { name: "stream", scenario: "normal", args: ["7", "--dry-run", "--output-format", "stream-json"], requests: 1, status: 0 },
  { name: "json", scenario: "normal", args: ["7", "--dry-run", "--json", "--prompt", "Check only the changed line", "--model", "correctness=fixture/override"], requests: 1, status: 0 },
  { name: "conflict", scenario: "normal", args: ["7", "--json", "--output-format", "text"], requests: 0, status: 1 },
  { name: "fix-guard", scenario: "normal", args: ["7", "--fix-prompt"], requests: 0, status: 1 },
  { name: "invalid-number", scenario: "normal", args: ["not-a-number", "--dry-run"], requests: 0, status: 1 },
  { name: "negative-number", scenario: "normal", args: ["--dry-run", "--", "-1"], requests: 0, status: 1 },
  { name: "trivial", scenario: "trivial", args: ["7", "--dry-run", "--quiet"], requests: 0, status: 0 },
  { name: "forced-trivial", scenario: "trivial", args: ["7", "--dry-run", "--quiet", "--force"], requests: 1, status: 0 },
  { name: "post", scenario: "post", args: ["7", "--post", "--quiet", "--output-format", "stream-json"], requests: 1, status: 0 },
  { name: "post-dry", scenario: "post-dry", args: ["7", "--post", "--dry-run", "--quiet"], requests: 1, status: 0 },
  { name: "no-op", scenario: "no-op", args: ["7", "--output-format", "stream-json"], requests: 1, status: 0 },
  { name: "fresh", scenario: "fresh", args: ["7", "--dry-run", "--fresh", "--no-cache", "--output-format", "stream-json"], requests: 2, status: 0 },
];
const captures = [];
for (const spec of cases) {
  const box = await mkdtemp(join(tmpdir(), "revu-pr-review-"));
  const repo = join(box, "repo");
  const home = join(box, "home");
  const requests: Array<{ model: string; messages: unknown[] }> = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (/^\/v1\/default\/banks\/[^/]+\/memories\/recall$/.test(path)) return new Response(null, { status: 404 });
    assert.equal(path, "/v1/chat/completions");
    requests.push(await req.json() as (typeof requests)[number]);
    return Response.json({ choices: [{ message: { content: lens }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } } });
  } });
  try {
    await mkdir(repo);
    await mkdir(home);
    const env = { HOME: home, TMPDIR: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_CACHE_HOME: home, XDG_STATE_HOME: home, REVU_STATE_PATH: join(home, "state.db"), PATH: "/usr/bin:/bin" };
    const proc = Bun.spawn(["/bin/sh", join(import.meta.dir, "run.sh"), import.meta.dir, String(server.port), spec.scenario, process.execPath, "ts", join(root, "src/cli/index.ts"), "pr", ...spec.args], { cwd: repo, env, stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => proc.kill("SIGKILL"), 15_000);
    const [exit, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    clearTimeout(timer);
    assert.equal(exit, spec.status, `${spec.name}: ${stdout}${stderr}`);
    assert.equal(requests.length, spec.requests, `${spec.name}: ${stdout}${stderr}`);
    const optional = (file: string) => readFile(join(home, file), "utf8").catch((error) => { if (error.code === "ENOENT") return ""; throw error; });
    assert.equal(await optional("unexpected"), "", spec.name);
    const writes = await optional("writes");
    assert.equal(writes, spec.name === "post" ? "review\nsticky\n" : "", spec.name);
    const normalize = (s: string) => s.replaceAll(box, "<sandbox>").replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/g, "<run-id>")
      .replace(/"ts":"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z"/g, '"ts":"<timestamp>"')
      .replace(/"duration_ms":\d+(?=[,}])/g, '"duration_ms":0');
    captures.push({ ...spec, stdout: normalize(stdout), stderr: normalize(stderr), reads: await optional("reads"), writes,
      review: normalize(await optional("review-request")), sticky: normalize(await optional("sticky-request")), models: requests.map((request) => request.model) });
  } finally {
    server.stop(true);
    await rm(box, { recursive: true, force: true });
  }
}
const destination = join(root, "crates/revu/tests/golden/pr_review");
await mkdir(destination, { recursive: true });
await writeFile(join(destination, "cli.json"), `${JSON.stringify(captures, null, 2)}\n`);
