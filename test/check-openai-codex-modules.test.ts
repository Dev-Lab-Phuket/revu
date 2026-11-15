import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { main } from "../scripts/check-openai-codex/cli.ts";
import { runCheck } from "../scripts/check-openai-codex/run-check.ts";
import type { CheckOptions, ProbeSdk, QuestionRow } from "../scripts/check-openai-codex.ts";
import * as checker from "../scripts/check-openai-codex.ts";

const entry = new URL("../scripts/check-openai-codex.ts", import.meta.url);
const modules = new URL("../scripts/check-openai-codex/", import.meta.url);
const moduleNames = ["runtime", "evidence", "run-check", "auth", "cli", "oauth-isolation"];

// These references also keep all three original type exports under typecheck.
type PublicTypes = [ProbeSdk, CheckOptions, QuestionRow];
const publicTypeCount: PublicTypes["length"] = 3;

test("manual checker retains exactly its original public exports", () => {
  expect(publicTypeCount).toBe(3);
  expect(Object.keys(checker).sort()).toEqual(
    [
      "PINNED_PI_AI_VERSION",
      "runtimeVersions",
      "questionRows",
      "redactEvidence",
      "summarizePayload",
      "runCheck",
      "inventory",
      "authPath",
      "readAuth",
      "atomicAuth",
      "main",
      "isolatedOAuth",
    ].sort(),
  );
  expect(checker.main).toBe(main);
  expect(checker.runCheck).toBe(runCheck);
  expect(checker.PINNED_PI_AI_VERSION).toBe("0.73.1");
});

test("real OAuth worker reaches the original entry for network-free help", async () => {
  const output: string[] = [];
  expect(
    await checker.isolatedOAuth(["--help"], (text) => output.push(text), {
      createWorker: (data) => {
        expect(Object.hasOwn(data, "home")).toBe(false);
        return new Worker(entry, { workerData: data, stdout: true, stderr: true });
      },
    }),
  ).toBe(0);
  expect(output).toHaveLength(1);
  const report = JSON.parse(output[0] ?? "{}");
  expect(report.help).toContain("Manual G1.3:");
  expect(report.help).toContain("--owner-confirm");
  expect(report.runtime).toMatchObject({
    piAiExpected: "0.73.1",
    piAiObserved: "0.73.1",
    piAiMatchesPin: true,
    sdkSource: "not-loaded",
  });
}, 10_000);

test("worker and CLI dispatch stay in the entry with one shared SDK loader", async () => {
  const entrySource = await readFile(entry, "utf8");
  const sources = await Promise.all(
    moduleNames.map((name) => readFile(new URL(`${name}.ts`, modules), "utf8")),
  );
  const cli = sources[moduleNames.indexOf("cli")] ?? "";
  const oauth = sources[moduleNames.indexOf("oauth-isolation")] ?? "";
  expect(entrySource).toContain('if (!isMainThread && workerData?.kind === "revu-g1-oauth")');
  expect(entrySource).toContain(
    "else if (import.meta.main) process.exitCode = await main(process.argv.slice(2))",
  );
  expect(entrySource).toContain('import { loadSdk } from "./check-openai-codex/runtime.ts"');
  expect(entrySource).toContain("loadSdk,");
  expect(entrySource).toContain('...(typeof workerData.home === "string" ? { home: workerData.home } : {})');
  expect(cli).toContain("if (authMode && !deps.loadSdk && isMainThread)");
  expect(cli).toContain("return await isolatedOAuth(args, output, {\n        home,");
  expect(cli).toContain("...(deps.persistAuth ? { persistAuth: deps.persistAuth } : {})");
  expect(cli).toContain('import { loadSdk, runtimeVersions } from "./runtime.ts"');
  expect(cli).toContain('const sdkSource = sdkLoader === loadSdk ? "installed" : "injected"');
  expect(sources.join("\n").match(/function loadSdk\(/g)).toHaveLength(1);
  expect(oauth).toContain('new Worker(new URL("../check-openai-codex.ts", import.meta.url)');
  expect(new URL("../check-openai-codex.ts", new URL("oauth-isolation.ts", modules)).href).toBe(entry.href);
  for (const source of sources) {
    expect(source).not.toContain("import.meta.main");
    expect(source).not.toContain("workerData?.kind");
    expect(source).not.toMatch(/(?:from\s*|import\s*\()\s*["'][^"']*check-openai-codex\.ts/);
    const sdkImports = source.match(/^import\s+[^;]+from\s*["']@mariozechner\/pi-ai[^"']*["'];/gm) ?? [];
    for (const statement of sdkImports) expect(statement).toMatch(/^import type\s/);
  }
});

test("fresh entry import starts no CLI, SDK, auth reads or network", async () => {
  const source = [
    'import { mock } from "bun:test";',
    'const fs = await import("node:fs/promises");',
    "let calls = 0;",
    'const forbidden = () => { calls++; throw new Error("unexpected import side effect"); };',
    'mock.module("node:fs/promises", () => ({ ...fs, open: forbidden, lstat: forbidden, realpath: forbidden, readFile: forbidden }));',
    "globalThis.fetch = forbidden;",
    "Bun.spawn = forbidden;",
    "console.log = forbidden;",
    'Bun.plugin({ name: "deny-sdk-load", setup(build) { build.onLoad({ filter: /[\\/]@mariozechner[\\/]pi-ai[\\/]/ }, forbidden); } });',
    'process.argv = ["bun", "import-check", "--help"];',
    `const checker = await import(${JSON.stringify(entry.href)});`,
    'if (calls !== 0 || typeof checker.main !== "function") throw new Error("impure import");',
  ].join("\n");
  const child = Bun.spawn([process.execPath, "--eval", source], {
    cwd: fileURLToPath(new URL("..", entry)),
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(stderr).toBe("");
  expect(stdout).toBe("");
  expect(code).toBe(0);
}, 10_000);

for (const { mode, injectedSink, defaultHome } of [
  { mode: "--login", injectedSink: true, defaultHome: false },
  { mode: "--login", injectedSink: false, defaultHome: false },
  { mode: "--refresh-once", injectedSink: true, defaultHome: false },
  { mode: "--refresh-once", injectedSink: false, defaultHome: false },
  { mode: "--login", injectedSink: true, defaultHome: true },
  { mode: "--login", injectedSink: false, defaultHome: true },
  { mode: "--refresh-once", injectedSink: true, defaultHome: true },
  { mode: "--refresh-once", injectedSink: false, defaultHome: true },
]) {
  test(`OAuth CLI ${mode} ${defaultHome ? "default" : "custom"} home with ${injectedSink ? "injected" : "atomic"} parent persistence`, async () => {
    const source = `
      import { mock } from "bun:test";
      import { strict as assert } from "node:assert";
      import { EventEmitter } from "node:events";
      import { mkdtemp, readdir, lstat, rm } from "node:fs/promises";
      import { tmpdir } from "node:os";
      import { join, sep } from "node:path";
      const threads = await import("node:worker_threads");
      const forbidden = () => { throw new Error("live SDK/network forbidden"); };
      globalThis.fetch = forbidden;
      Bun.plugin({ name: "deny-sdk-load", setup(build) {
        build.onLoad({ filter: /[\\/]@mariozechner[\\/]pi-ai[\\/]/ }, forbidden);
      } });
      const home = await mkdtemp(join(tmpdir(), "revu-oauth-home-"));
      const os = await import("node:os");
      if (${defaultHome}) mock.module("node:os", () => ({ ...os, homedir: () => home }));
      let spawned = 0;
      let terminated = 0;
      let persisted = 0;
      let acknowledged = 0;
      const credentials = { access: "fixture-access", refresh: "fixture-refresh", expires: Date.now() + 600000 };
      class FakeWorker extends EventEmitter {
        stdout = new EventEmitter();
        stderr = new EventEmitter();
        constructor(url, options) {
          super();
          spawned++;
          assert.equal(url.href, ${JSON.stringify(entry.href)});
          assert.equal(options.workerData.kind, "revu-g1-oauth");
          assert.equal(options.workerData.home, home);
          assert.deepEqual(options.workerData.args, args);
          setTimeout(() => {
            this.emit("message", { kind: "sdk-loaded" });
            this.emit("message", { kind: "persist", credentials });
          }, 0);
        }
        postMessage(message) {
          assert.deepEqual(message, { persisted: true });
          acknowledged++;
          this.emit("message", { code: 0 });
        }
        async terminate() { terminated++; return 0; }
      }
      mock.module("node:worker_threads", () => ({ ...threads, isMainThread: true, Worker: FakeWorker }));
      const { main, authPath, readAuth } = await import(${JSON.stringify(entry.href)});
      const path = authPath(home);
      assert.ok(path.startsWith(home + sep));
      const args = [${JSON.stringify(mode)}, "--owner-confirm", "--auth-file", path];
      const output = [];
      try {
        const wrongHome = join(home, "other-home");
        assert.equal(await main(args, { home: wrongHome, output: text => output.push(text) }), 2);
        assert.equal(spawned, 0);
        assert.equal(JSON.parse(output.pop()).runtime.sdkSource, "not-loaded");
        const persistAuth = async (ownedPath, validated) => {
          assert.equal(ownedPath, path);
          assert.deepEqual(validated, credentials);
          persisted++;
        };
        assert.equal(await main(args, {
          ...(${defaultHome} ? {} : { home }), output: text => output.push(text),
          ...(${injectedSink} ? { persistAuth } : {})
        }), 0);
        assert.equal(spawned, 1);
        assert.equal(terminated, 1);
        assert.equal(acknowledged, 1);
        assert.equal(persisted, ${injectedSink ? 1 : 0});
        assert.deepEqual(output, []);
        if (${injectedSink}) {
          assert.deepEqual(await readdir(home), []);
        } else {
          assert.deepEqual(await readAuth(path, home), credentials);
          assert.equal((await lstat(path)).mode & 0o777, 0o600);
          const authDir = join(home, ".config", "revu", "auth");
          assert.equal((await lstat(authDir)).mode & 0o777, 0o700);
          assert.deepEqual(await readdir(authDir), ["openai-codex.json"]);
        }
      } finally {
        await rm(home, { recursive: true, force: true });
      }
      console.log("ok");
    `;
    const child = Bun.spawn([process.execPath, "--eval", source], {
      cwd: fileURLToPath(new URL("..", entry)),
      env: process.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const timeout = setTimeout(() => child.kill(), 8_000);
    try {
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(stderr).toBe("");
      expect(stdout).toBe("ok\n");
      expect(code).toBe(0);
    } finally {
      clearTimeout(timeout);
      child.kill();
      await child.exited;
    }
  }, 10_000);
}
