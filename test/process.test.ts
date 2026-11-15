import { expect, spyOn, test } from "bun:test";
import { runProcess } from "../src/runner/process.ts";

// Await each write and pace subsequent writes so overflow cannot hide in a single flush.
function pacedWriter(
  streams: ("stdout" | "stderr")[],
  rounds = 24,
  exitCode = 0,
  keepRunning = false,
): string {
  return `
    const streams = ${JSON.stringify(streams)};
    ${
      keepRunning
        ? `
      process.on("SIGTERM", () => {});
      // Fail-safe cleanup if the parent test fails before reaping this child.
      setTimeout(() => process.kill(process.pid, "SIGKILL"), 4_000).unref();
    `
        : ""
    }
    for (let i = 0; ${keepRunning ? "true" : `i < ${rounds}`}; i++) {
      await Promise.all(streams.map(name => new Promise((resolve, reject) => {
        process[name].write((name + ":").repeat(1024), error => error ? reject(error) : resolve());
      })));
      await Bun.sleep(2);
    }
    ${keepRunning ? "" : `process.exitCode = ${exitCode};`}
  `;
}

function outputPrefix(stream: "stdout" | "stderr", maxBytes: number): string {
  const pattern = `${stream}:`;
  return pattern.repeat(Math.ceil(maxBytes / pattern.length)).slice(0, maxBytes);
}

test("drains paced stdout beyond the default capture cap", async () => {
  const result = await runProcess([process.execPath, "-e", pacedWriter(["stdout"], 160)]);
  expect(result).toEqual({
    exitCode: 0,
    stdout: outputPrefix("stdout", 1_000_000),
    stderr: "",
    timedOut: false,
  });
});

test("drains paced stderr beyond a small capture cap", async () => {
  const result = await runProcess([process.execPath, "-e", pacedWriter(["stderr"])], {
    maxBytes: 31,
  });
  expect(result).toEqual({
    exitCode: 0,
    stdout: "",
    stderr: outputPrefix("stderr", 31),
    timedOut: false,
  });
});

test("drains both streams concurrently with zero capture", async () => {
  const result = await runProcess([process.execPath, "-e", pacedWriter(["stdout", "stderr"])], {
    maxBytes: 0,
  });
  expect(result).toEqual({ exitCode: 0, stdout: "", stderr: "", timedOut: false });
});

test("preserves genuine nonzero exits after both streams overflow", async () => {
  const result = await runProcess([process.execPath, "-e", pacedWriter(["stdout", "stderr"], 24, 23)], {
    maxBytes: 31,
  });
  expect(result).toEqual({
    exitCode: 23,
    stdout: outputPrefix("stdout", 31),
    stderr: outputPrefix("stderr", 31),
    timedOut: false,
  });
});

test("times out and kills an overflowing writer that ignores TERM", async () => {
  const controller = new AbortController();
  const started = performance.now();
  const pending = runProcess([process.execPath, "-e", pacedWriter(["stdout", "stderr"], 24, 0, true)], {
    maxBytes: 31,
    timeoutMs: 500,
    signal: controller.signal,
  });
  try {
    const result = await pending;
    // TERM is ignored; completion must follow escalation, not the 4s fail-safe.
    expect(performance.now() - started).toBeGreaterThanOrEqual(1_400);
    expect(performance.now() - started).toBeLessThan(3_000);
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toBe(outputPrefix("stdout", 31));
    expect(result.stderr).toBe(outputPrefix("stderr", 31));
  } finally {
    controller.abort();
    await pending;
  }
});

test("drains queued output after exit before cancelling readers", async () => {
  let cancelled = false;
  const stream = () =>
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        await Bun.sleep(10);
        if (cancelled) return;
        controller.enqueue(new TextEncoder().encode("final output"));
        controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
  const spawn = spyOn(Bun, "spawn").mockReturnValue({
    stdout: stream(),
    stderr: stream(),
    exited: Promise.resolve(23),
  } as unknown as ReturnType<typeof Bun.spawn>);
  try {
    expect(await runProcess(["fixture"])).toEqual({
      exitCode: 23,
      stdout: "final output",
      stderr: "final output",
      timedOut: false,
    });
    expect(cancelled).toBe(false);
  } finally {
    spawn.mockRestore();
    await Bun.sleep(20);
  }
});

test("does not time out an exited child while output pipes remain open", async () => {
  let cancelled = 0;
  const stream = () =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("buffered output"));
      },
      cancel() {
        cancelled++;
      },
    });
  let killed = false;
  const kill = () => {
    killed = true;
  };
  const spawn = spyOn(Bun, "spawn").mockReturnValue({
    stdout: stream(),
    stderr: stream(),
    exited: Promise.resolve(23),
    kill,
  } as unknown as ReturnType<typeof Bun.spawn>);
  try {
    expect(await runProcess(["fixture"], { timeoutMs: 25 })).toEqual({
      exitCode: 23,
      stdout: "buffered output",
      stderr: "buffered output",
      timedOut: false,
    });
    expect(cancelled).toBe(2);
    expect(killed).toBe(false);
  } finally {
    spawn.mockRestore();
  }
});

for (const maxBytes of [2_000_000, 1_000_000, 31, 0]) {
  test(`preserves fast exit output with capture cap ${maxBytes}`, async () => {
    const result = await runProcess(
      [
        process.execPath,
        "-e",
        `const { writeSync } = require("node:fs");
        for (let i = 0; i < 16; i++) {
          writeSync(1, "o".repeat(65_536));
          writeSync(2, "e".repeat(65_536));
        }
        process.exit(23);`,
      ],
      { maxBytes },
    );
    expect(result).toEqual({
      exitCode: 23,
      stdout: "o".repeat(Math.min(1_048_576, maxBytes)),
      stderr: "e".repeat(Math.min(1_048_576, maxBytes)),
      timedOut: false,
    });
  });
}

for (const maxBytes of [1_000_000, 31, 0]) {
  for (const timedOut of [false, true]) {
    test(`returns after direct child ${timedOut ? "timeout" : "exit"} with inherited pipes and cap ${maxBytes}`, async () => {
      const started = performance.now();
      const result = await runProcess(
        ["sh", "-c", `sleep 5 & printf '%0100d' 0; printf '%0100d' 0 >&2; ${timedOut ? "wait" : "exit 23"}`],
        { maxBytes, timeoutMs: timedOut ? 1_000 : 5_000 },
      );
      try {
        expect(performance.now() - started).toBeLessThan(3_000);
        expect(result.timedOut).toBe(timedOut);
        if (timedOut) expect(result.exitCode).not.toBe(0);
        else expect(result.exitCode).toBe(23);
        expect(result.stdout).toBe("0".repeat(Math.min(100, maxBytes)));
        expect(result.stderr).toBe("0".repeat(Math.min(100, maxBytes)));
      } finally {
        // The inherited-pipe descendant is finite; wait for it even if assertions fail.
        await Bun.sleep(Math.max(0, 5_200 - (performance.now() - started)));
      }
    }, 10_000);
  }
}

test("retains child result when stdin write fails", async () => {
  const result = await runProcess(
    [
      "sh",
      "-c",
      "dd bs=1 count=1 >/dev/null 2>/dev/null; exec 0<&-; printf stdout; printf stderr >&2; exit 23",
    ],
    {
      stdin: "x".repeat(10_000_000),
    },
  );

  expect(result.exitCode).toBe(23);
  expect(result.stdout).toBe("stdout");
  expect(result.stderr).toContain("stderr");
  expect(result.stderr).toContain("stdin failed:");
});

test("sanitizes explicit child environments without changing host", async () => {
  const sentinel = "context7-process-sentinel";
  const result = await runProcess(
    [process.execPath, "-e", "process.exit(process.env.CONTEXT7_API_KEY ? 41 : 0)"],
    {
      env: { CONTEXT7_API_KEY: sentinel },
    },
  );
  expect(result.exitCode).toBe(0);
});

test("reaps aborted child processes", async () => {
  const controller = new AbortController();
  const result = runProcess([process.execPath, "-e", "setInterval(() => {}, 1_000)"], {
    signal: controller.signal,
  });
  controller.abort("stop");

  await expect(result).resolves.toMatchObject({ timedOut: false });
});
