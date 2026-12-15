import { dirname, join, basename } from "node:path";
import { CodexCredentialStore } from "../../../src/runner/codex-credentials.ts";
import { CodexLockBusyError, withCodexAuthLock } from "../../../src/runner/codex-auth-lock.ts";
import { SubscriptionCoordinator, SubscriptionLimitError } from "../../../src/state/subscription.ts";
import { codexFixtureFilesystem } from "../../../test/helpers/codex-fixture-filesystem.ts";

const root = process.cwd();
if (!basename(root).startsWith(".revu-test-mixed-")) throw new Error("expected private fixture root");
const home = join(root, "fixture-home");
const authFile = join(home, "auth-owner", "openai-codex.json");
codexFixtureFilesystem(dirname(home));
const store = new CodexCredentialStore({ home, authFile, repositoryRoots: [], context: { kind: "owner-local" } });
const coordinator = new SubscriptionCoordinator(store, 1);
const out = (message: string) => console.log(`mixed: ${message}`);
const hold = async () => {
  out("holding");
  for await (const line of console) {
    if (line === "release") return;
  }
  throw new Error("missing release");
};
const action = process.env.REVU_MIXED_ACTION;
switch (action) {
  case "inspect": {
    const value = await coordinator.cooldown(Number(process.env.REVU_MIXED_NOW ?? Date.now()));
    out(value ? `${value.classification} ${value.resetsAt}` : "clear");
    break;
  }
  case "probe":
    try {
      await coordinator.withRequest(() => out("admitted"), { timeoutMs: 0 });
    } catch (err) {
      if (err instanceof CodexLockBusyError) out("busy");
      else if (err instanceof SubscriptionLimitError) out(`deferred ${err.cooldown.classification} ${err.cooldown.resetsAt}`);
      else throw err;
    }
    break;
  case "hold":
    await coordinator.withRequest(hold);
    break;
  case "publish": {
    const now = Date.now();
    const reset = now + 60_000;
    await coordinator.withRequest(() => coordinator.observeExhaustion("known", reset, now));
    out(`known ${reset}`);
    break;
  }
  case "mutation-init":
    await withCodexAuthLock(store, (mutation) => mutation.write({ access: "fixture-access", refresh: "fixture-refresh", expires: 1_800_000 }));
    out("seeded");
    break;
  case "mutation-hold":
    await withCodexAuthLock(store, hold);
    break;
  case "mutation-probe":
    try {
      await withCodexAuthLock(store, () => out("admitted"), { timeoutMs: 0 });
    } catch (err) {
      if (!(err instanceof CodexLockBusyError)) throw err;
      out("busy");
    }
    break;
  default:
    throw new Error("unknown mixed fixture action");
}
