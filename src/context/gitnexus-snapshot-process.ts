/** Bounded detached-process execution for the private snapshot lifecycle. */
import { type SnapshotProgress, snapshotProgressStream } from "./gitnexus-snapshot-progress.ts";
export interface SnapshotCommand {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  deadlineAt: number;
  maxOutputBytes: number;
  signal?: AbortSignal;
  stdin?: string;
  /** Analyzer only: wait for completion, or an explicit caller deadline. */
  waitForCompletion?: boolean;
  onProgress?: (value: SnapshotProgress) => void;
  /** Counts only; never receives output or process arguments. */
  onOutputBytes?: (bytes: number) => void;
}
export interface SnapshotCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}
export class SnapshotCleanupError extends Error {}
export type SnapshotProcess = (command: SnapshotCommand) => Promise<SnapshotCommandResult>;

// Same TERM/KILL, group probe and reader-settlement protocol as withMcpSession.
// Kept separate because that helper owns an MCP handshake, not arbitrary commands.
export const runSnapshotProcess: SnapshotProcess = async (command) => {
  if (command.signal?.aborted) throw new Error("snapshot aborted");
  if (Date.now() >= command.deadlineAt) throw new Error("snapshot deadline exceeded");
  const child = Bun.spawn(command.argv, {
    cwd: command.cwd,
    env: command.env,
    detached: process.platform !== "win32",
    stdin: command.stdin === undefined ? "ignore" : Buffer.from(command.stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const target = process.platform === "win32" ? child.pid : -child.pid;
  let failure: Error | undefined;
  let cleanupFailure = false;
  let cleanupDetail = "";
  let bytes = 0;
  const signal = (kind: "SIGTERM" | "SIGKILL") => {
    try {
      process.kill(target, kind);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
        cleanupFailure = true;
        cleanupDetail = `signal:${String((error as NodeJS.ErrnoException).code)}`;
      }
    }
  };
  let rejectStop!: (error: Error) => void;
  const stopped = new Promise<never>((_, reject) => {
    rejectStop = reject;
  });
  const stop = (message: string) => {
    failure ??= new Error(message);
    signal("SIGTERM");
    rejectStop(failure);
  };
  const abort = () => stop("snapshot aborted");
  const timer =
    command.waitForCompletion && command.deadlineAt === Number.POSITIVE_INFINITY
      ? undefined
      : setTimeout(() => stop("snapshot deadline exceeded"), command.deadlineAt - Date.now());
  command.signal?.addEventListener("abort", abort, { once: true });
  const readers = [child.stdout.getReader(), child.stderr.getReader()];
  const read = async (reader: (typeof readers)[number]) => {
    const chunks: Buffer[] = [];
    const progress = command.waitForCompletion ? snapshotProgressStream(command.onProgress) : undefined;
    while (true) {
      const next = await reader.read();
      let value: Buffer;
      try {
        value = progress
          ? Buffer.from(progress(next.done ? undefined : next.value))
          : Buffer.from(next.value ?? []);
      } catch {
        stop("snapshot output exceeded limit");
        return "";
      }
      bytes += value.byteLength;
      if (bytes > command.maxOutputBytes) {
        stop("snapshot output exceeded limit");
        return "";
      }
      if (value.length) chunks.push(value);
      if (next.done) return Buffer.concat(chunks).toString("utf8");
    }
  };
  const output = Promise.all(readers.map(read));
  const exit = child.exited.catch(() => child.exitCode ?? (child.signalCode ? 128 : 1));
  const settle = async (promise: Promise<unknown>, ms = 250) => {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise.then(
          () => true,
          () => true,
        ),
        new Promise<boolean>((resolve) => {
          timeout = setTimeout(() => resolve(false), ms);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  };
  const gone = async () => {
    if (target > 0) return child.exitCode !== null || child.signalCode !== null;
    for (let attempt = 0; attempt < 25; attempt++) {
      try {
        process.kill(target, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
        cleanupFailure = true;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return false;
  };
  let result: SnapshotCommandResult | undefined;
  let operationError: unknown;
  try {
    if (command.signal?.aborted) abort();
    const [exitCode, [stdout = "", stderr = ""]] = await Promise.race([Promise.all([exit, output]), stopped]);
    result = { exitCode, stdout, stderr };
  } catch (error) {
    operationError = error;
  } finally {
    clearTimeout(timer);
    command.signal?.removeEventListener("abort", abort);
    signal("SIGTERM");
    let reaped = await settle(exit);
    let absent = await gone();
    if (!absent || !reaped) {
      signal("SIGKILL");
      absent = await gone();
      reaped = await settle(exit);
    }
    const cancelled = await Promise.all(readers.map((reader) => settle(reader.cancel())));
    const drained = await settle(output);
    for (const reader of readers) {
      try {
        reader.releaseLock();
      } catch {}
    }
    // A redundant TERM can race group disappearance on Darwin (EPERM);
    // positive final absence plus reaping/reader settlement proves cleanup.
    if (absent && reaped && (drained || cancelled.every(Boolean))) cleanupFailure = false;
    if (!absent || !reaped || (!drained && !cancelled.every(Boolean))) {
      cleanupFailure = true;
      cleanupDetail += ` absent=${absent} reaped=${reaped} drained=${drained} cancelled=${cancelled.join(",")}`;
    }
  }
  try {
    command.onOutputBytes?.(Math.min(bytes, command.maxOutputBytes));
  } catch {
    /* Diagnostic only. */
  }
  if (cleanupFailure)
    throw new SnapshotCleanupError(
      `snapshot process cleanup incomplete; retain owned artifacts (${cleanupDetail})`,
      {
        cause:
          operationError ?? failure ?? (result?.exitCode ? new Error("snapshot command failed") : undefined),
      },
    );
  if (operationError) throw operationError;
  if (failure) throw failure;
  if (!result) throw new Error("snapshot process result missing");
  return result;
};
