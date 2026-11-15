import { sanitizedChildEnv } from "../child-env.ts";

export interface ProcessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface ProcessOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  stdin?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxBytes?: number;
}

export async function runProcess(argv: string[], options: ProcessOptions = {}): Promise<ProcessResult> {
  const maxBytes = options.maxBytes ?? 1_000_000;
  const spawnOptions: Bun.SpawnOptions.OptionsObject<"ignore" | "pipe", "pipe", "pipe"> = {
    stdin: options.stdin === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
  };
  if (options.cwd) spawnOptions.cwd = options.cwd;
  spawnOptions.env = sanitizedChildEnv(options.env ?? Bun.env);
  if (options.signal) spawnOptions.signal = options.signal;
  try {
    const proc = Bun.spawn(argv, spawnOptions);
    const stdinTask = writeStdin(proc, options.stdin).then(
      () => undefined,
      (error: unknown) => error,
    );
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGTERM");
      setTimeout(() => proc.kill("SIGKILL"), 1_000).unref?.();
    }, options.timeoutMs ?? 30_000);
    timeout.unref?.();
    const outputController = new AbortController();
    let outputDrainTimeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const [stdout, stderr, exitCode, stdinError] = await Promise.all([
        readBounded(proc.stdout, maxBytes, outputController.signal),
        readBounded(proc.stderr, maxBytes, outputController.signal),
        proc.exited.finally(() => {
          clearTimeout(timeout);
          // Exit can precede delivery of the final buffered chunks. Allow EOF first,
          // but bound the wait for descendants that keep inherited pipes open.
          outputDrainTimeout = setTimeout(() => outputController.abort(), 100);
        }),
        stdinTask,
      ]);
      return {
        exitCode,
        stdout,
        stderr: stdinError ? `${stderr}\nstdin failed: ${String(stdinError)}` : stderr,
        timedOut,
      };
    } finally {
      clearTimeout(timeout);
      clearTimeout(outputDrainTimeout);
      outputController.abort();
    }
  } catch (error) {
    return {
      exitCode: 127,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
      timedOut: false,
    };
  }
}

async function writeStdin(proc: Bun.Subprocess, stdin: string | undefined): Promise<void> {
  const stdinStream = proc.stdin;
  if (stdin === undefined || !stdinStream || typeof stdinStream === "number") return;
  await stdinStream.write(stdin);
  await stdinStream.end();
}

async function readBounded(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  const reader = stream.getReader();
  // Descendants may retain a pipe after the direct child has been reaped.
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      // Keep draining after the capture cap so healthy producers do not receive EPIPE.
      if (total >= maxBytes) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        chunks.push(value.slice(0, Math.max(0, value.byteLength - (total - maxBytes))));
        continue;
      }
      chunks.push(value);
    }
    return new TextDecoder().decode(Buffer.concat(chunks));
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

export interface SignalLifecycle {
  controller: AbortController;
  signal: AbortSignal;
  aborted: Promise<NodeJS.Signals>;
  dispose(): void;
  finalize<T>(work: Promise<T>, cleanup?: () => Promise<void> | void): Promise<T>;
}

export function runSignalLifecycle(processLike: NodeJS.Process = process): SignalLifecycle {
  const controller = new AbortController();
  let done = false;
  let resolveAbort!: (signal: NodeJS.Signals) => void;
  const aborted = new Promise<NodeJS.Signals>((resolve) => {
    resolveAbort = resolve;
  });
  const abort = (signal: NodeJS.Signals) => {
    if (done) return;
    done = true;
    controller.abort(signal);
    resolveAbort(signal);
  };
  processLike.once("SIGINT", abort);
  processLike.once("SIGTERM", abort);
  const dispose = () => {
    processLike.off("SIGINT", abort);
    processLike.off("SIGTERM", abort);
  };
  return {
    controller,
    signal: controller.signal,
    aborted,
    dispose,
    async finalize<T>(work: Promise<T>, cleanup?: () => Promise<void> | void): Promise<T> {
      try {
        return await work;
      } finally {
        dispose();
        if (controller.signal.aborted) await cleanup?.();
      }
    },
  };
}
