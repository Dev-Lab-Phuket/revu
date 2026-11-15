export {};

// Deterministic private-MCP transport fixture, never an installed analyzer.
const mode = process.argv[2];
if (mode === "descendant") {
  const child = Bun.spawn([process.execPath, import.meta.path, "ignore-term"], {
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  if (process.argv[3]) await Bun.write(process.argv[3], String(child.pid));
  await new Promise((resolve) => setTimeout(resolve, 100));
  process.exit(0);
}
if (mode === "ignore-term") {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}
if (mode === "hang") setInterval(() => {}, 1000);
let buffer = Buffer.alloc(0);
for await (const chunk of Bun.stdin.stream()) {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length) {
    const end = buffer.indexOf("\r\n\r\n");
    if (end < 0) break;
    const size = Number(
      buffer
        .subarray(0, end)
        .toString()
        .match(/Content-Length: (\d+)/)?.[1],
    );
    if (buffer.length < end + 4 + size) break;
    const message = JSON.parse(buffer.subarray(end + 4, end + 4 + size).toString());
    buffer = buffer.subarray(end + 4 + size);
    if (!message.id || mode === "hang") continue;
    if (mode === "malformed") {
      process.stdout.write("not-json\n");
      continue;
    }
    if (mode === "overflow") {
      process.stderr.write("x".repeat(10000));
      continue;
    }
    const result =
      message.method === "initialize"
        ? { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fixture", version: "1" } }
        : {
            env: {
              home: process.env.HOME,
              registry: process.env.GITNEXUS_HOME,
              preload: process.env.NODE_OPTIONS,
            },
            args: message.params.arguments,
          };
    const json = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
    if (mode === "future" && message.method === "initialize") {
      const forged = JSON.stringify({ jsonrpc: "2.0", id: message.id + 1, result: { forged: true } });
      process.stdout.write(`Content-Length: ${Buffer.byteLength(forged)}\r\n\r\n${forged}`);
    }
    process.stdout.write(`Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`);
    if (mode === "future" && message.method === "initialize") {
      const future = JSON.stringify({ jsonrpc: "2.0", id: message.id + 1, result: { fabricated: true } });
      process.stdout.write(`Content-Length: ${Buffer.byteLength(future)}\r\n\r\n${future}`);
    }
  }
}
