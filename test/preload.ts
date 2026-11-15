import { afterAll } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

const sandbox = mkdtempSync(join(tmpdir(), ".revu-test-"));
const statePath = join(sandbox, "state.db");

process.env.HOME = sandbox;
process.env.XDG_CONFIG_HOME = sandbox;
process.env.REVU_STATE_PATH = statePath;
process.env.TMPDIR = sandbox;

export const testSandbox = Object.freeze({ sandbox, statePath });

function isWithin(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function suiteFiles(): string {
  const explicit = Bun.argv
    .filter((arg) => /\.test\.[cm]?[jt]sx?$/.test(arg))
    .map((arg) => relative(process.cwd(), resolve(arg)))
    .sort();
  if (explicit.length) return `requested test files: ${explicit.join(", ")}`;

  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.test\.[cm]?[jt]sx?$/.test(entry.name)) files.push(relative(process.cwd(), path));
    }
  };
  const testDir = join(process.cwd(), "test");
  if (existsSync(testDir)) walk(testDir);
  return `suite file set (discovered; execution order unavailable): ${files.sort().join(", ")}`;
}

function assertIsolation(): void {
  const errors: string[] = [];
  const current = process.env.REVU_STATE_PATH;
  if (process.env.HOME !== sandbox) errors.push("HOME changed");
  if (process.env.XDG_CONFIG_HOME !== sandbox) errors.push("XDG_CONFIG_HOME changed");
  if (process.env.TMPDIR !== sandbox) errors.push("TMPDIR changed");
  if (!current || !isAbsolute(current) || !isWithin(sandbox, resolve(current)))
    errors.push("REVU_STATE_PATH escaped sandbox");

  // Ambient host DB/WAL/SHM and temp changes cannot be attributed to this
  // test process: production polling and independent tests may write concurrently.
  if (errors.length) throw new Error(`state-isolation guard failed: ${errors.join("; ")}\n${suiteFiles()}`);
}

// Acceptance uses `--parallel=1` with per-file isolation; this hook validates
// and removes this preload-owned sandbox; it is not a process-wide suite-final hook.
afterAll(() => {
  try {
    assertIsolation();
  } finally {
    rmSync(sandbox, { force: true, recursive: true });
  }
});
