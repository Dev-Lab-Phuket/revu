import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { runAuthCommand } from "../../src/cli/auth.ts";
import { CodexAuth } from "../../src/runner/codex-auth.ts";
import { CodexCredentialStore } from "../../src/runner/codex-credentials.ts";
import { codexFixtureFilesystem } from "../helpers/codex-fixture-filesystem.ts";

const home = process.argv[2];
if (!home) throw new Error("Missing sandbox home");
codexFixtureFilesystem(dirname(home));
process.umask(0o000);
const path = join(home, "private", "auth.json");
const store = new CodexCredentialStore({
  home,
  authFile: path,
  repositoryRoots: [],
  context: { kind: "owner-local" },
});
let calls = 0;
const auth = new CodexAuth(
  store,
  { kind: "owner-local" },
  { oauth: async () => ({ access: `fake-${++calls}`, refresh: "fake-refresh", expires: 1_800_000_000_000 }) },
);
const modes = [];
for (let i = 0; i < 2; i++) {
  const result = await runAuthCommand("login", "openai-codex", {
    auth,
    interactive: true,
    ci: false,
    stdout() {},
    ui: {
      interactive: true,
      authorize() {},
      async readCode() {
        return "fake";
      },
    },
  });
  if (!result.ok) throw new Error("Fake login failed");
  modes.push({ file: statSync(path).mode & 0o7777, directory: statSync(dirname(path)).mode & 0o7777 });
}
process.stdout.write(JSON.stringify({ modes, calls, access: store.read()?.access }));
