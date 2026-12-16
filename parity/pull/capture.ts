import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const workspace = resolve(import.meta.dir, "../..");
const revision = "9edfdfb73dab85e739a73b6014fbc1b9e6d36574";
const pinned = ["src", "agents", "prompts", "package.json", "bun.lock"];
const oracle = Bun.spawnSync(["git", "diff", "--quiet", revision, "--", ...pinned], { cwd: workspace });
const extras = Bun.spawnSync(["git", "ls-files", "--others", "--exclude-standard", "--", ...pinned], { cwd: workspace });
if (oracle.exitCode !== 0 || extras.exitCode !== 0 || extras.stdout.length !== 0) {
  throw new Error(`TypeScript reference does not match ${revision}`);
}

await (await import("./support/plan-cap.ts")).capturePlanCaps();

const cases = [
  { name: "pr_review_invalid_number", args: ["pr", "0", "--dry-run"], status: 1 },
  { name: "ask_offline_empty_question", args: ["ask", "7", "", "--output-format", "stream-json"], status: 2, events: ["ask.completed"] },
  { name: "pr_review_denied", args: ["pr", "7", "--dry-run", "--output-format", "stream-json"], status: 1, events: ["run.started", "run.failed"], reads: "pr view\n" },
  { name: "ask_offline_denied", args: ["ask", "7", "What changed?", "--output-format", "stream-json"], status: 1, events: ["ask.completed"], reads: "pr view\n" },
];
const dest = join(import.meta.dir, "support/golden");
for (const spec of cases) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "revu-pull-")));
  let modelRequests = 0;
  try {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
      modelRequests++;
      return new Response("unexpected model request", { status: 500 });
    } });
    try {
      const repo = join(root, "repo");
      const bin = join(root, "bin");
      const config = join(root, "config.toml");
      const stamp = "2026-01-01T00:00:00Z";
      const env = {
        PATH: `${bin}:/usr/bin:/bin`, HOME: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root,
        XDG_CACHE_HOME: root, XDG_STATE_HOME: root, TMPDIR: root, REVU_STATE_PATH: join(root, "state.db"),
        PULL_FIXTURE: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "", GIT_AUTHOR_DATE: stamp, GIT_COMMITTER_DATE: stamp,
      };
      await mkdir(repo);
      await mkdir(bin);
      await copyFile(join(import.meta.dir, "support/gh"), join(bin, "gh"));
      const chmod = Bun.spawnSync(["/bin/chmod", "700", join(bin, "gh")], { env });
      if (chmod.exitCode !== 0) throw new Error("cannot make fixture gh executable");
      for (const args of [
        ["init", "-b", "main"], ["remote", "add", "origin", "https://github.com/owner/repo.git"],
        ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "base"],
      ]) {
        const git = Bun.spawnSync(["git", ...args], { cwd: repo, env });
        if (git.exitCode !== 0) throw new Error(git.stderr.toString());
      }
      await writeFile(config, `[models]\nask = "fixture/ask"\n[engine.direct.endpoints.fixture]\ntransport = "openai-compatible"\nbase_url = "http://127.0.0.1:${server.port}/v1"\n[engine.direct.models]\n"fixture/ask" = "fixture"\n`);
      const proc = Bun.spawn([process.execPath, join(workspace, "src/cli/index.ts"), "--config", config, ...spec.args], {
        cwd: repo, env, stdout: "pipe", stderr: "pipe",
      });
      const timer = setTimeout(() => proc.kill(), 15_000);
      try {
        const [status, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
        const artifact = async (name: string) => readFile(join(root, name), "utf8").catch((error) => {
          if (error.code === "ENOENT") return "";
          throw error;
        });
        const writes = await artifact("writes");
        const reads = await artifact("reads");
        const events = spec.events ? stdout.trim().split("\n").map(line => JSON.parse(line).type) : [];
        if (status !== spec.status || modelRequests || writes || reads !== (spec.reads ?? "") || await artifact("unexpected") || JSON.stringify(events) !== JSON.stringify(spec.events ?? [])) {
          throw new Error(`${spec.name}: exit=${status}, model=${modelRequests}, reads=${reads}, writes=${writes}\n${stdout}${stderr}`);
        }
        const caseDir = join(dest, spec.name);
        await mkdir(join(caseDir, "expected"), { recursive: true });
        const normalize = (text: string) => text.replaceAll(root, "<sandbox>")
          .replace(/"ts":"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z"/g, '"ts":"<timestamp>"')
          .replace(/"run_id":"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"/g, '"run_id":"<run-id>"');
        await writeFile(join(caseDir, "case.json"), `${JSON.stringify({ args: spec.args, normalize: spec.events ? ["event_timestamp"] : [] })}\n`);
        await writeFile(join(caseDir, "expected/stdout"), normalize(stdout));
        await writeFile(join(caseDir, "expected/stderr"), normalize(stderr));
        if (spec.reads) await writeFile(join(caseDir, "expected/gh-reads"), reads);
        await writeFile(join(caseDir, "expected/status"), `${status}\n`);
      } finally {
        clearTimeout(timer);
      }
    } finally {
      server.stop(true);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
