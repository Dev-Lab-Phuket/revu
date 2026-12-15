import { basename, join } from "node:path";
import { CodexCredentialStore } from "../../../src/runner/codex-credentials.ts";
import { codexFixtureFilesystem } from "../../../test/helpers/codex-fixture-filesystem.ts";

const root = process.cwd();
if (!basename(root).startsWith(".revu-test-mixed-")) throw new Error("expected private fixture root");
codexFixtureFilesystem(root);
const home = join(root, "fixture-home");
const store = new CodexCredentialStore({
  home,
  authFile: join(home, "auth-owner/openai-codex.json"),
  repositoryRoots: [],
  context: { kind: "owner-local" },
});
const sample = { access: "fixture-access", refresh: "fixture-refresh", expires: 1_800_000, accountId: "ab" };
if (process.env.REVU_MIXED_ACTION === "mutation-init") {
  await store.write(sample);
  console.log("mixed: seeded");
} else if (process.env.REVU_MIXED_ACTION === "read") {
  const value = store.read();
  if (!value || value.access !== sample.access || value.refresh !== sample.refresh || value.expires !== sample.expires || value.accountId !== sample.accountId)
    throw new Error("credential readback differed");
  console.log("mixed: read");
} else {
  throw new Error("unexpected auth fixture action");
}
