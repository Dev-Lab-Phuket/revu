import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFixVerify } from "../src/fix/verify.ts";

async function withScript(
  source: string,
  run: (command: string, cwd: string) => Promise<void>,
): Promise<void> {
  const cwd = await mkdtemp(join(tmpdir(), "revu-fix-verify-"));
  const script = join(cwd, "verify.ts");
  await writeFile(script, source);
  await chmod(script, 0o755);
  try {
    await run(`${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`, cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

const argvScript = "process.stdout.write(JSON.stringify(Bun.argv.slice(2)));";

test("skips an empty command", async () => {
  await expect(runFixVerify({ command: "  ", cwd: "/missing", timeoutMs: 0 })).resolves.toEqual({
    status: "skipped",
    output: "",
  });
});

test("parses quoted argv without a shell", async () => {
  await withScript(argvScript, async (command, cwd) => {
    const result = await runFixVerify({
      command: `${command} "two words" 'three words'`,
      cwd,
      timeoutMs: 1_000,
    });
    expect(result).toEqual({ status: "passed", output: '["two words","three words"]' });
  });
});

test("maps exit codes and bounded combined output", async () => {
  await withScript(
    `process.stdout.write("out"); process.stderr.write("err"); process.exit(23);`,
    async (command, cwd) => {
      await expect(runFixVerify({ command, cwd, timeoutMs: 1_000 })).resolves.toEqual({
        status: "failed",
        output: "out\nerr",
      });
    },
  );
  await withScript(`process.stdout.write("x".repeat(1_100_000));`, async (command, cwd) => {
    const result = await runFixVerify({ command, cwd, timeoutMs: 1_000 });
    expect(result.status).toBe("passed");
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(1_000_000);
  });
});

test("times out and reaps a child process", async () => {
  await withScript("setInterval(() => {}, 1_000);", async (command, cwd) => {
    const result = await runFixVerify({ command, cwd, timeoutMs: 20 });
    expect(result.status).toBe("timeout");
  });
});

test("refuses invalid input before spawn", async () => {
  for (const input of [
    { command: '"unterminated', cwd: "/", timeoutMs: 1_000 },
    { command: "echo\nnext", cwd: "/", timeoutMs: 1_000 },
    { command: "echo", cwd: "/missing", timeoutMs: 1_000 },
    { command: "echo", cwd: "/", timeoutMs: 0 },
  ]) {
    await expect(runFixVerify(input)).resolves.toMatchObject({ status: "failed" });
  }
});

test("sanitizes the child environment and keeps injection literals as argv", async () => {
  const prior = process.env.CONTEXT7_API_KEY;
  process.env.CONTEXT7_API_KEY = "secret-sentinel";
  try {
    await withScript(
      `process.stdout.write(process.env.CONTEXT7_API_KEY ?? "missing");`,
      async (command, cwd) => {
        await expect(runFixVerify({ command, cwd, timeoutMs: 1_000 })).resolves.toEqual({
          status: "passed",
          output: "missing",
        });
      },
    );
    await withScript(argvScript, async (command, cwd) => {
      const result = await runFixVerify({
        command: `${command} '; touch never-runs'`,
        cwd,
        timeoutMs: 1_000,
      });
      expect(result).toEqual({ status: "passed", output: '["; touch never-runs"]' });
    });
  } finally {
    if (prior === undefined) delete process.env.CONTEXT7_API_KEY;
    else process.env.CONTEXT7_API_KEY = prior;
  }
  if (prior === undefined) expect(process.env.CONTEXT7_API_KEY).toBeUndefined();
});
