import { runAuthCommand } from "../../src/cli/auth.ts";

const result = await runAuthCommand("login", "openai-codex", {
  interactive: true,
  ci: false,
  ui: {
    interactive: true,
    authorize() {},
    async readCode() {
      return "fake-code";
    },
  },
});
process.exitCode = result.ok ? 0 : 1;
