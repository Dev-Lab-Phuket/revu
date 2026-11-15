import { expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { runDoctor } from "../src/cli/doctor.ts";
import { CodexOAuthCancelled, inspectIsolatedCodexSdk } from "../src/runner/codex-isolation.ts";
import { type CodexWorkerMessage, decodeWorkerMessage } from "../src/runner/codex-worker-protocol.ts";
import { codexFixture } from "./helpers/codex-fixture.ts";

const root = join(import.meta.dir, "..");
for (const mode of ["ipc-invalid", "inspection"])
  test(`doctor cancellation during inspection cleanup supersedes ${mode}`, async () => {
    let drained = false;
    let laterChecks = 0;
    const inspectionStub = new SharedArrayBuffer(4);
    let delivered: CodexWorkerMessage | undefined;
    let deliveredBeforeCancellation: CodexWorkerMessage | undefined;
    let stubBeforeCancellation = false;
    const counts = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    const pending = runDoctor({
      loadConfig: async () => {
        laterChecks++;
        throw new Error("later check must not run");
      },
      codexSdkInspect: () =>
        inspectIsolatedCodexSdk({
          createWorker(data) {
            const worker = new Worker(new URL("./fixtures/codex-oauth-worker.ts", import.meta.url), {
              workerData: { ...data, entry: "fixture", fixtureMode: mode, inspectionStub },
              stdout: true,
              stderr: true,
            });
            worker.on("message", (raw: unknown) => {
              if (mode === "inspection") delivered = decodeWorkerMessage(raw);
            });
            const terminate = worker.terminate.bind(worker);
            spyOn(worker, "terminate").mockImplementation(async () => {
              deliveredBeforeCancellation = delivered;
              stubBeforeCancellation = Atomics.load(new Int32Array(inspectionStub), 0) === 1;
              process.emit("SIGTERM");
              const code = await terminate();
              drained = true;
              return code;
            });
            return worker;
          },
        }),
    });
    await expect(pending).rejects.toBeInstanceOf(CodexOAuthCancelled);
    if (mode === "inspection") {
      expect(stubBeforeCancellation).toBe(true);
      expect(deliveredBeforeCancellation).toEqual({
        kind: "inspection",
        version: "0.73.1",
        oauth: true,
        providers: ["openai-codex"],
      });
    } else {
      expect(stubBeforeCancellation).toBe(false);
      expect(deliveredBeforeCancellation).toBeUndefined();
    }
    expect(drained).toBe(true);
    expect(laterChecks).toBe(0);
    expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(counts);
  });

test("doctor SIGINT/SIGTERM drain SDK worker, cancel CLI and never check config or probe", async () => {
  const home = codexFixture("doctor-cancel-");
  let child: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
  try {
    const binary = join(home, "revu");
    const build = await Bun.build({
      root,
      entrypoints: [join(root, "src/cli/index.ts"), join(root, "src/runner/codex-oauth-worker.ts")],
      external: ["@receptron/laya", "onnxruntime-node"],
      compile: { outfile: binary },
      plugins: [
        {
          name: "offline-doctor",
          setup(builder) {
            builder.onResolve({ filter: /doctor\.ts$/ }, (args) =>
              args.importer.endsWith("/src/cli/index.ts")
                ? { path: join(root, "test/fixtures/codex-doctor-command.ts") }
                : undefined,
            );
            builder.onResolve({ filter: /codex-sdk\.ts$/ }, () => ({
              path: join(root, "test/fixtures/codex-doctor-sdk.ts"),
            }));
          },
        },
      ],
    });
    expect(build.success).toBe(true);
    for (const [signal, exit] of [
      ["SIGINT", 130],
      ["SIGTERM", 143],
    ] as const) {
      child = Bun.spawn([binary, "doctor", "--model-probe", "openai/offline"], {
        cwd: home,
        stdin: "ignore",
        env: { ...process.env, HOME: home, PI_OAUTH_CALLBACK_HOST: "127.0.0.1" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const until = Date.now() + 5000;
      while (!existsSync(join(home, "worker-heartbeat"))) {
        if (Date.now() > until) throw new Error("SDK inspection barrier timeout");
        await Bun.sleep(10);
      }
      child.kill(signal);
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(code).toBe(exit);
      expect(out + err).toContain("cancelled");
      expect(out + err).not.toContain("SDK unavailable");
      expect(existsSync(join(home, "later-check"))).toBe(false);
      expect(existsSync(join(home, "probe-called"))).toBe(false);
      const last = readFileSync(join(home, "worker-heartbeat"), "utf8");
      await Bun.sleep(100);
      expect(readFileSync(join(home, "worker-heartbeat"), "utf8")).toBe(last);
      rmSync(join(home, "worker-heartbeat"));
    }
  } finally {
    if (child && child.exitCode === null) {
      child.kill("SIGKILL");
      await child.exited;
    }
    rmSync(home, { recursive: true, force: true });
  }
}, 60000);
