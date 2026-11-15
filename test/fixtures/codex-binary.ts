import { inspectIsolatedCodexSdk, isolatedCodexOAuth } from "../../src/runner/codex-isolation.ts";

if (process.argv.includes("inspect")) console.log(JSON.stringify(await inspectIsolatedCodexSdk()));
else {
  const operation = process.argv.includes("login") ? "login" : "refresh";
  const mode = process.argv.includes("failure") ? "throw" : process.argv.includes("timeout") ? "hang" : "ok";
  try {
    const result = await isolatedCodexOAuth({
      operation,
      credentials: { access: "fake", refresh: mode, expires: 0 },
      timeoutMs: mode === "hang" ? 500 : 10_000,
      ui: {
        interactive: true,
        authorize() {},
        async readCode({ hidden }) {
          if (!hidden) throw new Error("unsafe input");
          return mode;
        },
      },
    });
    console.log(JSON.stringify(result));
  } catch (error) {
    console.log(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
  }
}
