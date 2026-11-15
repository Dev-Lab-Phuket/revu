import { sanitizedChildEnv } from "../child-env.ts";

export interface ProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  truncated: boolean;
  killedForOutput: boolean;
}

export interface ProcessOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  signal: AbortSignal | undefined;
  timeoutMs: number;
  maxOutputBytes: number;
}

export async function runProcess(argv: string[], options: ProcessOptions): Promise<ProcessResult> {
  if (options.signal?.aborted) throw new Error("aborted");
  const child = Bun.spawn(argv, {
    cwd: options.cwd,
    env: options.env ?? sanitizedChildEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  let outputTerminationRequested = false;
  let forceTimer: ReturnType<typeof setTimeout> | undefined;
  const terminate = () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    forceTimer ??= setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, 250);
  };
  const terminateForOutput = () => {
    outputTerminationRequested = true;
    terminate();
  };
  const timer = setTimeout(() => {
    timedOut = true;
    terminate();
  }, options.timeoutMs);
  options.signal?.addEventListener("abort", terminate, { once: true });
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      readBounded(child.stdout, options.maxOutputBytes, terminateForOutput),
      readBounded(child.stderr, options.maxOutputBytes, terminateForOutput),
      child.exited,
    ]);
    if (options.signal?.aborted) throw new Error("aborted");
    if (timedOut) throw new Error("timed out");
    return {
      stdout: stdout.text,
      stderr: stderr.text,
      exitCode: exitCode ?? 1,
      truncated: stdout.truncated || stderr.truncated,
      killedForOutput: outputTerminationRequested && child.signalCode !== null,
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", terminate);
    terminate();
    if (forceTimer) clearTimeout(forceTimer);
  }
}

async function readBounded(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  onTruncate: () => void,
): Promise<{ text: string; truncated: boolean }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      const available = limit - bytes;
      if (available <= 0) {
        onTruncate();
        return { text: Buffer.concat(chunks).toString("utf8"), truncated: true };
      }
      const chunk = next.value.subarray(0, available);
      chunks.push(chunk);
      bytes += chunk.length;
      if (chunk.length < next.value.length) {
        onTruncate();
        return { text: Buffer.concat(chunks).toString("utf8"), truncated: true };
      }
    }
    return { text: Buffer.concat(chunks).toString("utf8"), truncated: false };
  } finally {
    reader.releaseLock();
  }
}
