import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, killLiveSubprocesses, runChecked } from "./helpers/subprocess.ts";

afterEach(killLiveSubprocesses);

async function childPid(dir: string): Promise<number> {
  const until = Date.now() + 2_000;
  while (Date.now() < until) {
    try {
      return Number(await readFile(join(dir, "pid"), "utf8"));
    } catch {
      await Bun.sleep(10);
    }
  }
  throw new Error("child did not write pid");
}

function expectGone(pid: number) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    expect((error as NodeJS.ErrnoException).code).toBe("ESRCH");
    return;
  }
  throw new Error(`child ${pid} is still alive`);
}

test("deadline kills and awaits the child before rejecting", () =>
  withDir(async (dir) => {
    // Capture the OS PID at spawn, without requiring the child to execute first.
    const spawn = spyOn(Bun, "spawn");
    try {
      const started = Date.now();
      const pending = runChecked([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
        cwd: dir,
        timeoutMs: 100,
      });
      const proc = spawn.mock.results[0]?.value as Bun.Subprocess | undefined;
      await expect(pending).rejects.toThrow(/timed out after 100ms/);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(proc).toBeDefined();
      if (!proc) throw new Error("expected spawned child");
      expectGone(proc.pid);
    } finally {
      spawn.mockRestore();
    }
  }));

test.each(["stdout", "stderr"] as const)(
  "deadline cancels inherited %s after the child exits",
  async (pipe) => {
    let cancelled = false;
    const held = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const closed = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
    const spawn = spyOn(Bun, "spawn").mockReturnValue({
      stdout: pipe === "stdout" ? held : closed,
      stderr: pipe === "stderr" ? held : closed,
      exited: Promise.resolve(0),
      exitCode: 0,
      signalCode: null,
    } as Bun.Subprocess<"ignore", "pipe", "pipe">);
    try {
      const pending = runChecked(["exited-parent"], { cwd: process.cwd(), timeoutMs: 20 });
      // Bound the regression itself: the old implementation leaves the read pending.
      const result = await Promise.race([
        pending.then(
          () => "resolved",
          (error: Error) => error.message,
        ),
        Bun.sleep(200).then(() => "read outlived deadline"),
      ]);
      expect(result).toBe("exited-parent timed out after 20ms");
      expect(cancelled).toBe(true);
    } finally {
      spawn.mockRestore();
    }
  },
);

test("cleanup reaps an abandoned pending subprocess", () =>
  withDir(async (dir) => {
    const pending = runChecked(child(), { cwd: dir });
    const rejected = expect(pending).rejects.toThrow();
    const pid = await childPid(dir);
    await killLiveSubprocesses();
    expectGone(pid);
    await rejected;
    await killLiveSubprocesses();
  }));

test("checked subprocess preserves stderr and trims stdout", () =>
  withDir(async (dir) => {
    await expect(
      runChecked([process.execPath, "-e", 'console.error("child failure"); process.exit(7)'], { cwd: dir }),
    ).rejects.toThrow("child failure");
    expect(await runChecked([process.execPath, "-e", 'console.log("  success  ")'], { cwd: dir })).toBe(
      "success",
    );
  }));

test("git helper runs in the supplied repository", () =>
  withDir(async (dir) => {
    await git(dir, ["init", "--quiet"]);
    expect(await git(dir, ["rev-parse", "--is-inside-work-tree"])).toBe("true");
  }));

async function withDir(work: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "revu-subprocess-"));
  try {
    await work(dir);
  } finally {
    await killLiveSubprocesses();
    await rm(dir, { recursive: true, force: true });
  }
}

function child() {
  return [
    process.execPath,
    "-e",
    'require("node:fs").writeFileSync("pid", String(process.pid)); setInterval(() => {}, 1000);',
  ];
}
