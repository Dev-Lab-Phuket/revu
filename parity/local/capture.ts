// bun parity/local/capture.ts <output-root>
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import cases from "./shared/cases.json";

const workspace = resolve(import.meta.dir, "../..");
const shared = join(import.meta.dir, "shared");
const destination = process.argv[2];
if (!destination) throw new Error("usage: bun parity/local/capture.ts <new output-root>");
const outputRoot = resolve(destination);
const configTemplate = await readFile(join(shared, "base.toml"), "utf8");
const cacheArgs = ["branch", "main", "--profile", "quick", "--quiet", "--json"];

function cacheSummary(actual: Awaited<ReturnType<typeof command>>, calls: number) {
  const output = JSON.parse(actual.stdout);
  const { chunks_reused, tasks_reused, tasks_total, cache } = output.stats;
  return { status: actual.code, stderr: actual.stderr, calls, chunks_reused, tasks_reused, tasks_total, cache };
}
const response = await readFile(join(shared, "model-response.json"), "utf8");
const scratch = await realpath(await mkdtemp(join(tmpdir(), "revu-local-capture-")));

function newEnv(root: string) {
  return {
    PATH: "/usr/bin:/bin", HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache"),
    REVU_STATE_PATH: join(root, "state.db"), TMPDIR: join(root, "tmp"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "", LC_ALL: "C", TZ: "UTC",
  };
}
async function initEnv(root: string) {
  const env = newEnv(root);
  for (const dir of [env.HOME, env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_CACHE_HOME, env.TMPDIR]) {
    await mkdir(dir, { recursive: true });
  }
  return env;
}

async function command(argv: string[], cwd: string, env: ReturnType<typeof newEnv>, timeout: number) {
  const child = Bun.spawn(argv, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let expired = false;
  const timer = setTimeout(() => { expired = true; child.kill("SIGKILL"); }, timeout);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (expired || child.signalCode) throw new Error(`${argv[0]} did not exit normally: ${stderr}`);
    return { stdout, stderr, code };
  } finally {
    clearTimeout(timer);
  }
}

const reportStamp = /\b[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}-[0-9]{3}Z(?=\.md\b)/g;
function normalize(text: string, repo: string, root: string) {
  return text.replaceAll(repo, "<repo>").replaceAll(root, "<sandbox>")
    .replace(reportStamp, "<timestamp>")
    .replace(/("(?:id|run_id|session_id)"\s*:\s*")[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?=")/g, "$1<uuid>")
    .replace(/(Reviewed by [^\n]+ · run )[0-9a-f]{8}\b/g, "$1<run-prefix>")
    .replace(/("ts"\s*:\s*")[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z(?=")/g, "$1<timestamp>")
    .replace(/("(?:duration_ms|elapsed_ms)"\s*:\s*)[0-9]+/g, "$1<duration>");
}

async function reports(repo: string, root: string) {
  const dir = join(repo, ".revu", "reports");
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw error; }
  const result: Record<string, string> = {};
  for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    if (!entry.isFile()) throw new Error(`not a regular report file: ${entry.name}`);
    const key = normalize(entry.name, repo, root);
    if (Object.hasOwn(result, key)) throw new Error(`report normalization collision: ${key}`);
    result[key] = normalize(await readFile(join(dir, entry.name), "utf8"), repo, root);
  }
  return result;
}

let createdOutput = false;
let success = false;
try {
  const installEnv = await initEnv(join(scratch, "install"));
  let dependenciesPresent = true;
  try { await readdir(join(workspace, "node_modules")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; dependenciesPresent = false; }
  if (!dependenciesPresent) {
    const install = await command([process.execPath, "install", "--frozen-lockfile"], workspace, installEnv, 180_000);
    if (install.code !== 0) throw new Error(`dependency setup failed: ${install.stdout}${install.stderr}`);
  }
  await mkdir(dirname(outputRoot), { recursive: true });
  await mkdir(outputRoot); // Never replace a previous capture or clean up a caller-owned directory.
  createdOutput = true;
  for (const spec of [...cases, { name: "state_cache", args: cacheArgs }]) {
    const root = join(scratch, spec.name);
    const env = await initEnv(root);
    const repo = join(root, "repo");
    await mkdir(repo);
    const setup = await command(["/bin/sh", join(shared, "fixture.sh")], repo, env, 15_000);
    if (setup.code !== 0) throw new Error(`fixture setup failed: ${setup.stderr}`);
    let calls = 0;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions") {
        return new Response("unexpected fixture request", { status: 404 });
      }
      await request.arrayBuffer();
      calls++;
      return new Response(response, { headers: { "Content-Type": "application/json" } });
    }});
    try {
      const config = join(root, "fixture.toml");
      await writeFile(config, configTemplate.replace("@ENDPOINT@", `http://127.0.0.1:${server.port}/v1`));
      const invoke = (extra: string[] = []) => command([process.execPath, join(workspace, "src/cli/index.ts"), "--config", config, ...spec.args, ...extra], repo, env, 30_000);
      const actual = await invoke();
      if (spec.name === "state_cache") {
        const samples = [cacheSummary(actual, calls)];
        for (const args of [[], ["--fresh"], ["--no-cache"]]) {
          const before = calls;
          samples.push(cacheSummary(await invoke(args), calls - before));
        }
        if (samples.some(sample => sample.status !== 0)) throw new Error(JSON.stringify(samples));
        await writeFile(join(outputRoot, "state_cache.json"), `${JSON.stringify(samples, null, 2)}\n`);
        continue;
      }
      const name = join(outputRoot, `${spec.name}.json`);
      const artifact = { stdout: normalize(actual.stdout, repo, root), stderr: normalize(actual.stderr, repo, root), status: actual.code, reports: await reports(repo, root) };
      if (calls === 0 || artifact.status !== 0 || Object.keys(artifact.reports).length === 0) {
        throw new Error(`${spec.name} failed (${calls} fake model calls): ${JSON.stringify(artifact)}`);
      }
      await writeFile(name, `${JSON.stringify(artifact, null, 2)}\n`);
    } finally {
      await server.stop(true);
    }
  }
  success = true;
} finally {
  try {
    if (createdOutput && !success) await rm(outputRoot, { recursive: true, force: true });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
