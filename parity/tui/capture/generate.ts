// Run against the pinned, unchanged TypeScript source with an isolated child environment.
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../../..");
const destination = process.argv[2];
if (!destination) throw new Error("usage: bun parity/tui/capture/generate.ts <new output-directory>");
const output = resolve(destination);
const scratch = await mkdtemp(join(tmpdir(), "revu-tui-capture-"));
const env = {
  PATH: "/usr/bin:/bin", HOME: join(scratch, "home"),
  XDG_CONFIG_HOME: join(scratch, "config"), XDG_DATA_HOME: join(scratch, "data"),
  XDG_CACHE_HOME: join(scratch, "cache"), XDG_STATE_HOME: join(scratch, "state"),
  TMPDIR: join(scratch, "tmp"), REVU_STATE_PATH: join(scratch, "state", "history.db"),
  BUN_INSTALL_CACHE_DIR: join(scratch, "install"),
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
  GIT_ALLOW_PROTOCOL: "", TZ: "UTC", LC_ALL: "C",
};

async function bun(args: string[], timeout: number) {
  const child = Bun.spawn([process.execPath, ...args], {
    cwd: root, env, stdin: "ignore", stdout: "inherit", stderr: "inherit",
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
  try {
    if (await child.exited !== 0) throw new Error(`capture child failed: ${args[0]}`);
  } finally {
    clearTimeout(timer);
  }
}

let created = false;
try {
  await Promise.all([env.HOME, env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_CACHE_HOME,
    env.XDG_STATE_HOME, env.TMPDIR].map(path => mkdir(path)));
  try {
    await stat(join(root, "node_modules"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await bun(["install", "--frozen-lockfile"], 180_000);
  }
  await mkdir(output);
  created = true;
  await bun([join(import.meta.dir, "reference.ts"), output], 30_000);
  await bun([join(import.meta.dir, "terminal.ts"), output], 30_000);
} catch (error) {
  if (created) await rm(output, { recursive: true, force: true });
  throw error;
} finally {
  await rm(scratch, { recursive: true, force: true });
}
