// Test-only TTY shim; production CLI and state initialization remain unchanged.
Object.defineProperty(process.stdout, "isTTY", { value: true });

// A worker heartbeat does not prove its parent has installed signal handlers.
const readiness = setInterval(() => {
  if (process.listenerCount("SIGINT") === 0 || process.listenerCount("SIGTERM") === 0) return;
  require("node:fs").writeFileSync(require("node:path").join(process.env.HOME, "parent-ready"), "ready");
  clearInterval(readiness);
}, 1);
readiness.unref();

// Force asynchronous pipe delivery without a timing race: exit must wait for
// the write callback, not merely enqueue the diagnostic.
const write = process.stderr.write.bind(process.stderr);
process.stderr.write = ((...args: Parameters<typeof write>) => {
  setImmediate(() => write(...args));
  return true;
}) as typeof process.stderr.write;
console.error = (...args: unknown[]) => {
  process.stderr.write(`${args.map(String).join(" ")}\n`);
};
