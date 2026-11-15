import { lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { testSandbox } from "../preload.ts";

/** Test-resource boundary, not an interceptor for arbitrary SQLite or FS calls. */
export function assertOwnedTestPath(root: string, path: string): void {
  if (!isAbsolute(path)) throw new Error(`test resource must be absolute: ${path}`);
  // Resolve existing ancestors too, so a symlink cannot turn a lexical child into an escape.
  let ancestor = resolve(path);
  const suffix: string[] = [];
  while (true) {
    try {
      ancestor = realpathSync(ancestor);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      try {
        if (lstatSync(ancestor).isSymbolicLink())
          throw new Error(`test resource traverses dangling symlink: ${path}`);
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code !== "ENOENT") throw statError;
      }
      const parent = resolve(ancestor, "..");
      if (parent === ancestor) throw error;
      suffix.unshift(basename(ancestor));
      ancestor = parent;
    }
  }
  const inside = relative(realpathSync(root), join(ancestor, ...suffix));
  if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside))
    throw new Error(`test resource escaped owned sandbox: ${path}`);
}

/** Restore hermetic defaults on every call; intentional fixture overrides stay test-owned. */
export function testChildEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = {
    ...process.env,
    HOME: testSandbox.sandbox,
    XDG_CONFIG_HOME: testSandbox.sandbox,
    REVU_STATE_PATH: testSandbox.statePath,
    TMPDIR: testSandbox.sandbox,
    ...overrides,
  };
  for (const key of ["HOME", "XDG_CONFIG_HOME", "REVU_STATE_PATH", "TMPDIR"] as const) {
    const path = env[key];
    // A relative state override deliberately exercises production config rejection.
    if (key === "REVU_STATE_PATH" && path && !isAbsolute(path)) continue;
    if (path === testSandbox.sandbox && key !== "REVU_STATE_PATH") continue;
    if (!path) throw new Error(`missing test child ${key}`);
    assertOwnedTestPath(testSandbox.sandbox, path);
  }
  return env;
}

/** Own exactly one child and its directory; abort never enumerates or kills siblings. */
export function startIsolatedTestChild(argv: string[]) {
  const root = mkdtempSync(join(testSandbox.sandbox, "child-"));
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn(argv, {
      cwd: root,
      env: testChildEnv({
        HOME: root,
        XDG_CONFIG_HOME: root,
        REVU_STATE_PATH: join(root, "state.db"),
        TMPDIR: root,
      }),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return {
    root,
    proc,
    async dispose() {
      try {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
        await proc.exited;
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
}
