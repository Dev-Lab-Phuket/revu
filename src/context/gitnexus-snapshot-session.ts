import type { SnapshotLaunch } from "./gitnexus-snapshot.ts";
import { SnapshotCleanupError } from "./gitnexus-snapshot-process.ts";

export type SnapshotMcpCall = (name: string, args: Record<string, unknown>) => Promise<unknown>;
export interface SnapshotSessionOptions {
  signal?: AbortSignal;
  timeoutMs: number;
  maxOutputBytes: number;
}
export type SnapshotSession = <T>(
  launch: SnapshotLaunch,
  options: SnapshotSessionOptions,
  work: (call: SnapshotMcpCall, remaining: () => number) => Promise<T>,
) => Promise<T>;

/** Private counterpart of withMcpSession: explicit env and cancellation are mandatory. */
export const snapshotMcpSession: SnapshotSession = async (launch, options, work) => {
  options.signal?.throwIfAborted();
  const deadline = Date.now() + options.timeoutMs;
  const proc = Bun.spawn([...launch.argv], {
    cwd: launch.cwd,
    env: { ...launch.env },
    detached: process.platform !== "win32",
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const target = process.platform === "win32" ? proc.pid : -proc.pid;
  const readers = [proc.stdout.getReader(), proc.stderr.getReader()];
  let outstanding: { id: number; reply?: Record<string, unknown> } | undefined;
  let buffer = Buffer.alloc(0);
  let bytes = 0;
  let failure: unknown;
  let exited = false;
  let nextId = 1;
  let active = false;
  let closed = false;
  const signal = (kind: "SIGTERM" | "SIGKILL") => {
    try {
      process.kill(target, kind);
    } catch {
      /* Final absence/reaping is authoritative. */
    }
  };
  const fail = (error: unknown) => {
    failure ??= error;
    signal("SIGTERM");
  };
  const abort = () => fail(options.signal?.reason ?? new DOMException("Aborted", "AbortError"));
  options.signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => fail(new Error("snapshot MCP deadline exceeded")), options.timeoutMs);
  const parse = () => {
    while (buffer.length) {
      let payload: string;
      if (buffer.subarray(0, 15).toString().toLowerCase().startsWith("content-length:")) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        const length = Number(
          buffer
            .subarray(0, end)
            .toString()
            .match(/content-length:\s*(\d+)/i)?.[1],
        );
        if (!Number.isSafeInteger(length) || length < 0 || length > options.maxOutputBytes)
          throw new Error("snapshot MCP invalid frame");
        if (buffer.length < end + 4 + length) return;
        payload = buffer.subarray(end + 4, end + 4 + length).toString("utf8");
        buffer = buffer.subarray(end + 4 + length);
      } else {
        const end = buffer.indexOf(10);
        if (end < 0) return;
        payload = buffer.subarray(0, end).toString("utf8");
        buffer = buffer.subarray(end + 1);
      }
      if (!payload.trim()) continue;
      const message = JSON.parse(payload) as Record<string, unknown>;
      if (message.jsonrpc !== "2.0") throw new Error("snapshot MCP invalid response");
      if (typeof message.id === "number" && message.id === outstanding?.id) {
        if (outstanding.reply) throw new Error("snapshot MCP duplicate response");
        outstanding.reply = message;
      }
    }
  };
  const read = async (reader: (typeof readers)[number], stdout: boolean) => {
    try {
      while (true) {
        const value = await reader.read();
        if (value.done) return;
        bytes += value.value.byteLength;
        if (bytes > options.maxOutputBytes) throw new Error("snapshot MCP output exceeded limit");
        if (stdout) {
          buffer = Buffer.concat([buffer, value.value]);
          parse();
        }
      }
    } catch (error) {
      if (!closed) fail(error);
    }
  };
  const reading = Promise.all(readers.map((reader, index) => read(reader, index === 0)));
  const exit = proc.exited.then(
    () => {
      exited = true;
    },
    () => {
      exited = true;
    },
  );
  const remaining = () => Math.max(0, deadline - Date.now());
  const send = (message: unknown) => {
    const json = JSON.stringify(message);
    proc.stdin.write(`Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`);
  };
  const request = async (method: string, params: unknown) => {
    if (closed || active) throw new Error("snapshot MCP closed or overlapping calls");
    active = true;
    const id = nextId++;
    // Any buffered pre-request bytes cannot authorize this request.
    if (buffer.length) throw new Error("snapshot MCP unsolicited partial frame");
    outstanding = { id };
    try {
      send({ jsonrpc: "2.0", id, method, params });
      while (true) {
        if (failure) throw failure;
        options.signal?.throwIfAborted();
        if (!remaining()) throw new Error("snapshot MCP deadline exceeded");
        const reply = outstanding?.reply;
        if (reply) {
          outstanding = undefined;
          if (reply.error || !("result" in reply)) throw new Error("snapshot MCP response error");
          const result = reply.result;
          if (result && typeof result === "object" && (result as { isError?: unknown }).isError === true)
            throw new Error("snapshot MCP tool error");
          return result;
        }
        if (exited) throw new Error("snapshot MCP exited before response");
        await new Promise((resolve) => setTimeout(resolve, Math.min(10, remaining())));
      }
    } finally {
      active = false;
    }
  };
  const settle = async (promise: Promise<unknown>) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise.then(
          () => true,
          () => true,
        ),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), 250);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const absent = async () => {
    for (let i = 0; i < 25; i++) {
      try {
        process.kill(target, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return false;
  };
  let callback: Promise<unknown> | undefined;
  let result: unknown;
  let operationError: unknown;
  let cleanupError: Error | undefined;
  try {
    options.signal?.throwIfAborted();
    await request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "revu", version: "0" },
    });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    callback = Promise.resolve().then(() =>
      work((name, args) => request("tools/call", { name, arguments: args }), remaining),
    );
    // Deadline/abort must also interrupt a callback between tool calls.
    const interrupted = new Promise<never>((_, reject) => {
      const check = () => {
        if (failure || options.signal?.aborted || !remaining()) {
          reject(failure ?? options.signal?.reason ?? new Error("snapshot MCP deadline exceeded"));
          return;
        }
        if (!closed) setTimeout(check, Math.min(10, remaining()));
      };
      check();
    });
    result = await Promise.race([callback, interrupted]);
  } catch (error) {
    operationError = error;
  } finally {
    closed = true;
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
    try {
      proc.stdin.end();
    } catch {}
    signal("SIGTERM");
    let reaped = await settle(exit);
    let gone = await absent();
    if (!reaped || !gone) {
      signal("SIGKILL");
      reaped = await settle(exit);
      gone = await absent();
    }
    await Promise.all(readers.map((reader) => settle(reader.cancel())));
    const drained = await settle(reading);
    if (!reaped || !gone || !drained)
      cleanupError = new SnapshotCleanupError("snapshot MCP cleanup incomplete");
    // Arbitrary callbacks cannot be forcibly cancelled: retain artifacts if they do not settle.
    if (callback && !(await settle(callback)))
      cleanupError = new SnapshotCleanupError("snapshot MCP callback did not settle");
  }
  if (cleanupError) throw cleanupError;
  if (operationError) throw operationError;
  return result as never;
};
