import { dirname, join } from "node:path";
import { runAuthCommand } from "../../src/cli/auth.ts";
import { CodexAuth } from "../../src/runner/codex-auth.ts";
import { CodexCredentialStore } from "../../src/runner/codex-credentials.ts";
import { codexFixtureFilesystem } from "../helpers/codex-fixture-filesystem.ts";

const home = process.argv[2];
const mode = process.argv[3];
if (!home) throw new Error("Missing sandbox home");
codexFixtureFilesystem(dirname(home));
// Keep a real, open stdin pipe: flowing input must keep this process alive.
// Only terminal metadata/raw-mode control are faked; no OAuth or browser calls.
const input = process.stdin;
Object.defineProperty(input, "isTTY", { value: true });
Object.defineProperty(process.stdout, "isTTY", { value: true });
input.isRaw = false;
const rawModes: boolean[] = [];
input.setRawMode = (raw) => {
  input.isRaw = raw;
  rawModes.push(raw);
  return input;
};
const initialFlow = input.readableFlowing;
const store = new CodexCredentialStore({
  home,
  authFile: join(home, "private/auth.json"),
  repositoryRoots: [],
  context: { kind: "owner-local" },
});
const auth = new CodexAuth(
  store,
  { kind: "owner-local" },
  {
    oauth: async ({ ui }) => {
      if (!ui) throw new Error("Missing UI");
      const controller = new AbortController();
      const code = ui.readCode({ hidden: true, signal: controller.signal });
      if (mode === "abort") queueMicrotask(() => controller.abort());
      if ((await code) !== "CODE_CANARY") throw new Error("Unexpected hidden input");
      return { access: "fake-access", refresh: "fake-refresh", expires: 1_800_000_000_000 };
    },
  },
);
const result = await runAuthCommand("login", "openai-codex", {
  auth,
  interactive: true,
  ci: false,
  stdout() {},
});
process.stdout.write(
  JSON.stringify({
    ok: result.ok,
    initialFlow,
    finalFlow: input.readableFlowing,
    paused: input.isPaused(),
    rawModes,
    dataListeners: input.listenerCount("data"),
  }),
);
// Match the CLI: no forced exit, and leave the parent-owned stdin pipe open.
process.exitCode = result.ok ? 0 : 1;
