import { expect, test } from "bun:test";

test("real terminal startup renders, stays alive, and restores the terminal on quit", async () => {
  let output = "";
  const decoder = new TextDecoder();
  let queries = "";
  const terminalClosed = Promise.withResolvers<void>();
  const child = Bun.spawn([process.execPath, "test/tui-startup-probe.ts"], {
    env: { ...process.env, TERM: "xterm-256color" },
    terminal: {
      cols: 100,
      rows: 30,
      data(terminal, bytes) {
        const text = decoder.decode(bytes, { stream: true });
        output += text;
        queries += text;
        const queryPattern = new RegExp(`${String.fromCharCode(27)}\\[(14t|6n)`);
        while (true) {
          const query = queries.match(queryPattern);
          if (!query) break;
          terminal.write(query[1] === "14t" ? "\x1b[4;600;1000t" : "\x1b[1;1R");
          queries = queries.slice((query.index ?? 0) + query[0].length);
        }
        // Keep only a possible split query prefix, never re-answer an old query.
        queries = queries.slice(-4);
      },
      exit() {
        output += decoder.decode();
        terminalClosed.resolve();
      },
    },
  });
  const timeout = setTimeout(() => child.kill(), 10000);
  try {
    for (
      let attempt = 0;
      attempt < 100 && !output.includes("STARTUP_RENDERED") && child.exitCode === null;
      attempt++
    ) {
      await Bun.sleep(50);
    }
    expect(output).toContain("STARTUP_RENDERED");
    await Bun.sleep(250);
    expect(child.exitCode).toBeNull();
    child.terminal?.write("q");
    expect(await child.exited).toBe(0);
    await terminalClosed.promise;
    expect(output).toContain("\x1b[?1049l");
    expect(output).toContain("\x1b[?25h");
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null) child.kill();
    await child.exited;
    child.terminal?.close();
  }
}, 15000);
