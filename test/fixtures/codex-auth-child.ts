import { Database } from "bun:sqlite";
import { spyOn } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { CodexAuth } from "../../src/runner/codex-auth.ts";
import { withCodexAuthLock } from "../../src/runner/codex-auth-lock.ts";
import { CodexCredentialStore } from "../../src/runner/codex-credentials.ts";
import { isolatedCodexOAuth } from "../../src/runner/codex-isolation.ts";
import { decodeWorkerRequest, encodeWorkerMessage } from "../../src/runner/codex-worker-protocol.ts";
import { codexFixtureFilesystem } from "../helpers/codex-fixture-filesystem.ts";

async function wait(home: string, name: string, signal?: AbortSignal) {
  const until = Date.now() + 5000;
  while (!existsSync(join(home, name))) {
    if (signal?.aborted) throw new Error("fixture wait cancelled");
    if (Date.now() >= until) throw new Error(`fixture barrier timeout: ${name}`);
    await Bun.sleep(10);
  }
  if (signal?.aborted) throw new Error("fixture wait cancelled");
}
function mark(home: string, name: string) {
  writeFileSync(join(home, name), "ready", { mode: 0o600 });
}
if (!isMainThread) {
  const { home, request } = workerData as { home: string; request: string };
  decodeWorkerRequest(request);
  appendFileSync(join(home, "refreshes"), "refresh\n", { mode: 0o600 });
  mark(home, "worker-started");
  await wait(home, "worker-release");
  mark(home, "worker-late-result");
  parentPort?.postMessage(
    encodeWorkerMessage({
      kind: "result",
      credentials: {
        access: "winner",
        refresh: "winner-refresh",
        expires: 900000,
        accountId: "winner-account",
      },
    }),
  );
} else {
  const [home, authFile, action] = process.argv.slice(2);
  if (!home || !authFile || !action) throw new Error("fixture arguments missing");
  codexFixtureFilesystem(dirname(home));
  const controller = new AbortController();
  const exec = Database.prototype.exec;
  spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string) {
    try {
      return exec.call(this, sql);
    } finally {
      if (sql === "BEGIN IMMEDIATE") mark(home, `attempt-${action}`);
    }
  });
  if (action === "early-race-two") {
    const inode = fs.lstatSync(authFile).ino;
    const stat = fs.fstatSync;
    let armed = true;
    spyOn(fs, "fstatSync").mockImplementation(((...args: Parameters<typeof fs.fstatSync>) => {
      const before = stat(...args);
      if (
        armed &&
        existsSync(join(home, "ready-two")) &&
        existsSync(join(home, "start")) &&
        Number(before.ino) === inode
      ) {
        armed = false;
        mark(home, "snapshot-opened");
        const until = Date.now() + 5000;
        while (!existsSync(join(home, "snapshot-release"))) {
          if (Date.now() > until) throw new Error("snapshot barrier timeout");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
      }
      return stat(...args);
    }) as typeof fs.fstatSync);
  }
  const store = new CodexCredentialStore(
    { home, authFile, repositoryRoots: [], context: { kind: "owner-local" } },
    (step) => {
      if (action === "interrupted-write" && step === "rename") {
        process.stdout.write("temporary-synced\n");
        process.kill(process.pid, "SIGKILL");
      }
      if (action === `commit-${step}`) {
        controller.abort();
        mark(home, "commit-held");
        const until = Date.now() + 10000;
        while (!existsSync(join(home, "commit-release"))) {
          if (Date.now() > until) throw new Error("commit barrier timeout");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
      }
      if (
        (action.startsWith("early-") || action.startsWith("reactive-") || action.startsWith("commit-")) &&
        step === "rename"
      )
        appendFileSync(join(home, "commits"), "commit\n", { mode: 0o600 });
    },
  );
  if (action.startsWith("early-") || action.startsWith("reactive-") || action.startsWith("commit-")) {
    const auth = new CodexAuth(
      store,
      { kind: "owner-local" },
      {
        now: () => (action === "early-race-two" ? 600001 : 0),
        oauth: (options) =>
          isolatedCodexOAuth(options, {
            createWorker: (data) =>
              new Worker(new URL(import.meta.url), {
                workerData: { ...data, home },
                stdout: true,
                stderr: true,
              }),
          }),
      },
    );
    const snapshot = store.readSnapshot();
    if (!snapshot) throw new Error("missing fake credentials");
    const id = action.endsWith("two") ? "two" : "one";
    mark(home, `ready-${id}`);
    await wait(home, "start");
    const task = auth.task();
    try {
      const result = action.startsWith("reactive-")
        ? await task.rejected(snapshot, { signal: controller.signal })
        : await task.acquire({ signal: controller.signal });
      writeFileSync(join(home, `result-${id}`), JSON.stringify(result), { mode: 0o600 });
    } catch (error) {
      process.stderr.write(`${(error as Error).message}\n`);
      process.exitCode = 2;
    }
  } else if (action === "ignore-term") {
    process.on("SIGTERM", () => {});
    mark(home, "mutation-held");
    await wait(home, "mutation-release");
  } else if (action === "ordered-login") {
    const auth = new CodexAuth(
      store,
      { kind: "owner-local" },
      {
        oauth: async (options) => {
          mark(home, "mutation-held");
          await wait(home, "mutation-release", options.signal);
          return { access: "new-login", refresh: "new-login-refresh", expires: 900000 };
        },
      },
    );
    await auth.login({
      interactive: true,
      authorize() {},
      async readCode() {
        return "fake";
      },
    });
  } else if (action === "exclusive-lock") {
    const db = new Database(`${authFile}.lock`, { readwrite: true, create: false });
    try {
      db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
      process.stdout.write("locked\n");
      await Bun.stdin.stream().getReader().read();
      db.exec("COMMIT");
    } finally {
      db.close();
    }
  } else if (action === "shared-reader") {
    const db = new Database(`${authFile}.subscription.lock`, { readwrite: true, create: false });
    try {
      db.exec("BEGIN");
      db.query("SELECT count(*) FROM revu_auth_lock").get();
      process.stdout.write("locked\n");
      await Bun.stdin.stream().getReader().read();
      db.exec("COMMIT");
    } finally {
      db.close();
    }
  } else {
    process.stderr.write("waiting\n");
    await withCodexAuthLock(store, async (locked) => {
      process.stdout.write("locked\n");
      if (action === "hold") await Bun.stdin.stream().getReader().read();
      if (action === "ordered-logout") {
        mark(home, "mutation-held");
        await wait(home, "mutation-release");
        locked.logout();
      }
      if (action === "write" || action === "interrupted-write")
        locked.write({ access: "child-access", refresh: "child-refresh", expires: 10000 });
      if (action === "logout") locked.logout();
    });
  }
}
