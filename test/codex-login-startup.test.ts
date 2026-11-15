import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import { runAuthCommand } from "../src/cli/auth.ts";
import { ConfigSchema } from "../src/config.ts";
import { CODEX_ROTATION_WARNING } from "../src/runner/codex-capabilities.ts";
import { CodexCredentialStore } from "../src/runner/codex-credentials.ts";
import * as isolation from "../src/runner/codex-isolation.ts";
import { testSandbox } from "./preload.ts";

/** Real native cold startup and SDK import; stubbed OAuth success is not owner-bug reproduction. Linux sticky /tmp policy is not mocked. */
test.skipIf(process.platform !== "darwin")(
  "cold Codex login reaches stubbed handoff through native startup and actual SDK import",
  async () => {
    const home = realpathSync(mkdtempSync(join(realpathSync(testSandbox.sandbox), "codex-login-startup-")));
    const authFile = join(home, ".config", "revu", "auth-owner", "openai-codex.json");
    const originalFetch = globalThis.fetch;
    const callbackHost = process.env.PI_OAUTH_CALLBACK_HOST;
    const realOAuth = isolation.isolatedCodexOAuth;
    let worker: Worker | undefined;
    let workerStarted = false;
    let nativeLockReady = false;
    let authorized = 0;
    let prompted = 0;
    let networkAttempts = 0;
    let phase = "default factory / native initialization";
    const output: string[] = [];
    const denyNetwork = Object.assign(
      async () => {
        networkAttempts++;
        throw new Error("Offline startup probe refuses network");
      },
      {
        preconnect() {
          networkAttempts++;
          throw new Error("Offline startup probe refuses network");
        },
      },
    ) as typeof fetch;
    globalThis.fetch = denyNetwork;
    process.env.PI_OAUTH_CALLBACK_HOST = "127.0.0.1";
    // Redirect only worker construction, preserving the real supervisor and the
    // default auth factory. The fixture installs the SDK execution-only stub.
    const redirectWorker = spyOn(isolation, "isolatedCodexOAuth").mockImplementation((options) =>
      realOAuth(
        { ...options, timeoutMs: 5000 },
        {
          createWorker(data) {
            phase = "native lock metadata";
            // No second SQLite descriptor: closing one can release advisory locks.
            nativeLockReady =
              (statSync(`${authFile}.lock`).mode & 0o7777) === 0o600 &&
              (statSync(dirname(authFile)).mode & 0o7777) === 0o700;
            phase = "worker startup / actual SDK import";
            worker = new Worker(new URL("./fixtures/codex-login-startup/worker.ts", import.meta.url), {
              workerData: { ...data, entry: "offline-codex-startup" },
              stdout: true,
              stderr: true,
            });
            workerStarted = true;
            return worker;
          },
        },
      ),
    );
    try {
      const result = await runAuthCommand("login", "openai-codex", {
        config: ConfigSchema.parse({}), // Never discover user configuration.
        home,
        interactive: true,
        ci: false,
        stdout: (line) => output.push(line),
        ui: {
          interactive: true,
          authorize() {
            phase = "stubbed handoff";
            authorized++;
          },
          async readCode() {
            prompted++;
            return "offline-fake-code";
          },
        },
      });
      // Only safe counters/booleans reach assertions; failures retain a phase,
      // never raw SDK errors, auth URLs/codes, tokens or absolute auth paths.
      expect({
        ok: result.ok,
        warning: output[0] === CODEX_ROTATION_WARNING,
        workerStarted,
        nativeLockReady,
        authorized,
        prompted,
        networkAttempts,
      }).toEqual({
        ok: true,
        warning: true,
        workerStarted: true,
        nativeLockReady: true,
        authorized: 1,
        prompted: 1,
        networkAttempts: 0,
      });
      phase = "fake credential commit / native lock release";
      const store = new CodexCredentialStore({
        home,
        authFile,
        repositoryRoots: [],
        context: { kind: "owner-local" },
      });
      const saved = store.read();
      expect(saved?.accountId === "offline-fake-account").toBe(true);
      expect(saved?.access === "offline-fake-access").toBe(true);
      expect(saved?.refresh === "offline-fake-refresh").toBe(true);
      expect(statSync(authFile).mode & 0o7777).toBe(0o600);
      expect(statSync(`${authFile}.lock`).size > 0).toBe(true);
      expect(existsSync(`${authFile}.lock-journal`)).toBe(false);
      // Reacquisition proves release, without any OAuth or status/doctor call.
      await store.logout({ timeoutMs: 0 });
      expect(existsSync(authFile)).toBe(false);
    } catch {
      throw new Error(
        `Offline Codex startup probe failed at ${phase}; safe counts: ${JSON.stringify({ workerStarted, nativeLockReady, authorized, prompted, networkAttempts })}`,
      );
    } finally {
      redirectWorker.mockRestore();
      globalThis.fetch = originalFetch;
      if (callbackHost === undefined) Reflect.deleteProperty(process.env, "PI_OAUTH_CALLBACK_HOST");
      else process.env.PI_OAUTH_CALLBACK_HOST = callbackHost;
      await worker?.terminate();
      rmSync(home, { recursive: true, force: true });
    }
  },
  15_000,
);
