import { expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { atomicAuth, authPath, isolatedOAuth, readAuth } from "../scripts/check-openai-codex.ts";

const entry = new URL("../scripts/check-openai-codex.ts", import.meta.url);
const runtime = new URL("../scripts/check-openai-codex/runtime.ts", import.meta.url);

// Only the SDK loader is replaced: real workerData, entry dispatch, CLI ownership
// checks, refresh reads, persistence messages and parent writes remain in use.
for (const mode of ["--login", "--refresh-once"]) {
  for (const injectedSink of [false, true]) {
    test(`real OAuth worker dispatch honours custom home for ${mode} with ${injectedSink ? "injected" : "atomic"} persistence`, async () => {
      const root = await mkdtemp(join(tmpdir(), "revu-oauth-worker-"));
      const home = join(root, "home");
      const path = authPath(home);
      const prior = { access: "fixture-prior-access", refresh: "fixture-prior-refresh", expires: 1 };
      const credentials = {
        access: "fixture-new-access",
        refresh: "fixture-new-refresh",
        expires: Date.now() + 600_000,
      };
      const bootstrap = join(root, "worker.ts");
      let worker: Worker | undefined;
      let persisted = 0;
      try {
        await mkdir(home, { mode: 0o700 });
        if (mode === "--refresh-once") await atomicAuth(path, prior, home);
        const source = `
            import { mock } from "bun:test";
            import { strict as assert } from "node:assert";
            const forbidden = () => { throw new Error("SDK/network forbidden"); };
            globalThis.fetch = forbidden;
            Bun.spawn = forbidden;
            Bun.plugin({ name: "deny-sdk-load", setup(build) {
              build.onLoad({ filter: /[\\/]@mariozechner[\\/]pi-ai[\\/]/ }, forbidden);
            } });
            let operations = 0;
            const runtime = await import(${JSON.stringify(runtime.href)});
            mock.module(${JSON.stringify(runtime.href)}, () => ({ ...runtime, loadSdk: async () => ({
              getModels: () => [], stream: forbidden,
              login: async () => {
                assert.equal(${JSON.stringify(mode)}, "--login");
                assert.equal(++operations, 1);
                return ${JSON.stringify(credentials)};
              },
              refresh: async (value) => {
                assert.equal(${JSON.stringify(mode)}, "--refresh-once");
                assert.deepEqual(value, ${JSON.stringify(prior)});
                assert.equal(++operations, 1);
                return ${JSON.stringify(credentials)};
              }
            }) }));
            await import(${JSON.stringify(entry.href)});
          `;
        await writeFile(bootstrap, source);
        const output: string[] = [];
        expect(
          await isolatedOAuth([mode, "--owner-confirm", "--auth-file", path], (text) => output.push(text), {
            home: join(root, "wrong-home"),
            persistAuth: async () => {
              persisted++;
              throw new Error("rejected ownership must not persist");
            },
            timeoutMs: 5_000,
            createWorker: (data) => {
              worker = new Worker(bootstrap, { workerData: data, stdout: true, stderr: true });
              return worker;
            },
          }),
        ).toBe(2);
        expect(JSON.parse(output.pop() ?? "{}").runtime.sdkSource).toBe("not-loaded");
        // Rejected ownership must leave the prior credentials (or empty home) intact.
        expect(persisted).toBe(0);
        if (mode === "--refresh-once") expect(await readAuth(path, home)).toEqual(prior);
        else expect(await readdir(home)).toEqual([]);
        expect(
          await isolatedOAuth([mode, "--owner-confirm", "--auth-file", path], (text) => output.push(text), {
            home,
            timeoutMs: 5_000,
            createWorker: (data) => {
              worker = new Worker(bootstrap, { workerData: data, stdout: true, stderr: true });
              return worker;
            },
            ...(injectedSink
              ? {
                  persistAuth: async (ownedPath: string, value: typeof credentials) => {
                    expect(ownedPath).toBe(path);
                    expect(value).toEqual(credentials);
                    persisted++;
                  },
                }
              : {}),
          }),
        ).toBe(0);
        expect(persisted).toBe(injectedSink ? 1 : 0);
        expect(output).toHaveLength(1);
        for (const secret of [prior.access, prior.refresh, credentials.access, credentials.refresh]) {
          expect(output.join("\n")).not.toContain(secret);
        }
        const report = JSON.parse(output[0] ?? "{}");
        expect(report.rows[0].evidence.expiryDeltaMs).toBe(
          mode === "--refresh-once" ? credentials.expires - prior.expires : null,
        );
        expect(report.rows[0].evidence).toMatchObject({
          completed: true,
          refreshes: mode === "--refresh-once" ? 1 : 0,
          oauth: { context: "worker_thread" },
        });
        if (injectedSink) {
          if (mode === "--refresh-once") {
            expect(await readAuth(path, home)).toEqual(prior);
            expect(await readdir(join(home, ".config", "revu", "auth"))).toEqual(["openai-codex.json"]);
          } else expect(await readdir(home)).toEqual([]);
        } else {
          expect(await readAuth(path, home)).toEqual(credentials);
          expect((await lstat(path)).mode & 0o777).toBe(0o600);
          expect((await lstat(join(home, ".config", "revu", "auth"))).mode & 0o777).toBe(0o700);
          expect(await readdir(join(home, ".config", "revu", "auth"))).toEqual(["openai-codex.json"]);
        }
      } finally {
        await worker?.terminate();
        await rm(root, { recursive: true, force: true });
      }
    }, 10_000);
  }
}
