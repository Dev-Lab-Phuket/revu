import { Database } from "bun:sqlite";
import { spyOn } from "bun:test";
import * as fs from "node:fs";
import { dirname } from "node:path";
import { withCodexSubscriptionLock } from "../../src/runner/codex-auth-lock.ts";
import { CodexCredentialStore } from "../../src/runner/codex-credentials.ts";
import { SubscriptionCoordinator } from "../../src/state/subscription.ts";
import { codexFixtureFilesystem } from "../helpers/codex-fixture-filesystem.ts";

const [home, authFile, cap] = process.argv.slice(2);
if (!home || !authFile || !cap) throw new Error("missing fixture arguments");
codexFixtureFilesystem(dirname(home));
const store = new CodexCredentialStore({
  home,
  authFile,
  repositoryRoots: [],
  context: { kind: "owner-local" },
});
const coordinator = new SubscriptionCoordinator(store, Number(cap));
const abort = new AbortController();
let release!: () => void;
const barrier = new Promise<void>((r) => {
  release = r;
});
void (async () => {
  for await (const chunk of process.stdin) {
    const command = chunk.toString();
    if (command.includes("abort")) abort.abort();
    if (command.includes("release")) release();
  }
})();
const publication = process.argv[5];
if (publication === "pending") {
  console.log("waiting");
  await barrier;
  const reset = Date.now() + 3600000;
  await withCodexSubscriptionLock(store, "exhaustion", (db) => {
    db.query("UPDATE subscription_state SET classification='uncertain', resets_at=? WHERE id=1").run(reset);
  });
  console.log(`exhaustion ${reset}`);
  process.exit(0);
}
if (publication === "before" || publication === "after") {
  for (const name of ["linkSync", "renameSync"] as const) {
    const original = fs[name];
    spyOn(fs, name).mockImplementation((from, to) => {
      if (String(to).endsWith(".subscription.lock") && publication === "before") {
        console.log("publication");
        process.kill(process.pid, "SIGSTOP");
      }
      original(from, to);
      if (String(to).endsWith(".subscription.lock") && publication === "after") {
        console.log("publication");
        process.kill(process.pid, "SIGSTOP");
      }
    });
  }
}
if (
  publication === "double-exhaustion" ||
  publication === "publication-death" ||
  publication === "commit-exhaustion" ||
  publication === "commit-error"
) {
  console.log("waiting");
  try {
    await coordinator.withRequest(
      async () => {
        console.log("admitted");
        await barrier;
        const reset = Date.now() + 3600000;
        let failed = false;
        const observation = coordinator.observeExhaustion("known", reset, Date.now(), {
          timeoutMs: publication === "publication-death" ? 10000 : 100,
        });
        // Publication is paused at its first await behind both independent locks.
        if (publication === "publication-death") console.log(`exhaustion ${reset}`);
        try {
          await observation;
        } catch {
          failed = true;
        }
        if (!failed) throw new Error("expected failed independent publication");
        if (publication !== "publication-death") console.log(`exhaustion ${reset}`);
        await new Promise<void>((resolve) => {
          const poll = setInterval(() => {
            if (abort.signal.aborted) {
              clearInterval(poll);
              resolve();
            }
          }, 5);
        });
        if (publication === "commit-exhaustion" || publication === "commit-error") {
          const { performance } = await import("node:perf_hooks");
          const now = performance.now.bind(performance);
          let expired = false;
          spyOn(performance, "now").mockImplementation(() => now() + (expired ? 61000 : 0));
          const exec = Database.prototype.exec;
          spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string) {
            if (sql === "COMMIT") {
              if (publication === "commit-error") throw new Error("offline commit failure");
              try {
                return exec.call(this, sql);
              } catch (error) {
                expired = true;
                console.log("commit-expired");
                throw error;
              }
            }
            return exec.call(this, sql);
          } as typeof exec);
        }
      },
      { timeoutMs: 10000 },
    );
    console.log("released");
    process.exit(0);
  } catch (error) {
    console.log(error instanceof Error ? error.message : "fixture failure");
    process.exit(2);
  }
}
console.log("waiting");
try {
  if (publication === "blocked") {
    // A zero-wait call completes a real native slot-acquisition sweep. The
    // parent keeps every holder alive until this refusal is acknowledged;
    // process startup/output scheduling therefore cannot hide over-admission.
    try {
      await coordinator.withRequest(
        () => {
          console.log("unexpected-probe-admission");
          throw new Error("capacity probe dispatched while holders were active");
        },
        { timeoutMs: 0, signal: abort.signal },
      );
      throw new Error("capacity probe unexpectedly succeeded");
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "Timed out waiting for subscription request slot")
        throw error;
    }
    console.log("blocked");
  }
  await coordinator.withRequest(
    async () => {
      console.log("admitted");
      if (publication === "exhaustion") {
        const reset = Date.now() + 3600000;
        const original = Database.prototype.query;
        const fault = spyOn(Database.prototype, "query").mockImplementation(function (
          this: Database,
          sql: string,
        ) {
          if (sql.includes("SET classification=?, resets_at=?"))
            throw new Error("offline publication failure");
          return original.call(this, sql);
        } as typeof original);
        let failed = false;
        try {
          await coordinator.observeExhaustion("known", reset);
        } catch {
          failed = true;
        } finally {
          fault.mockRestore();
        }
        if (!failed) throw new Error("expected offline publication failure");
        console.log(`exhaustion ${reset}`);
      }
      await barrier;
    },
    { timeoutMs: 10000, signal: abort.signal },
  );
  console.log("released");
  process.exit(0);
} catch (error) {
  console.log(error instanceof Error ? error.message : "fixture failure");
  process.exit(2);
}
