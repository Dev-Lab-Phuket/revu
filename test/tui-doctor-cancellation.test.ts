import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { codexFixture } from "./helpers/codex-fixture.ts";

const root = join(import.meta.dir, "..");
test("TUI starts before SDK inspection; background cancellation and ordinary doctor failures degrade", async () => {
  const home = codexFixture("tui-doctor-cancel-");
  let child: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
  try {
    const binary = join(home, "revu");
    const config = join(home, "config.toml");
    const state = join(home, "state.sqlite");
    writeFileSync(config, '[memory]\nprovider = "file"\n[context]\nprovider = "git"\n');
    const build = await Bun.build({
      root,
      entrypoints: [join(root, "src/cli/index.ts"), join(root, "src/runner/codex-oauth-worker.ts")],
      external: ["@receptron/laya", "onnxruntime-node"],
      compile: { outfile: binary },
      plugins: [
        {
          name: "offline-tui-startup",
          setup(builder) {
            builder.onLoad({ filter: /src\/cli\/index\.ts$/ }, async (args) => ({
              loader: "ts",
              contents: (await Bun.file(args.path).text()).replace(
                "// DESIGN §4.",
                `import "${join(root, "test/fixtures/codex-tui-startup.ts")}";
// DESIGN §4.`,
              ),
            }));
            builder.onResolve({ filter: /doctor\.ts$/ }, (args) =>
              args.importer.endsWith("/src/cli/index.ts")
                ? { path: join(root, "test/fixtures/codex-tui-doctor.ts") }
                : undefined,
            );
            builder.onResolve({ filter: /codex-sdk\.ts$/ }, () => ({
              path: join(root, "test/fixtures/codex-doctor-sdk.ts"),
            }));
            // Amplify the worker-before-parent-handler scheduling window deterministically.
            builder.onLoad({ filter: /codex-isolation\.ts$/ }, async (args) => {
              const source = await Bun.file(args.path).text();
              const boundary = "const uiController = new AbortController();";
              expect(source.split(boundary)).toHaveLength(2);
              return {
                loader: "ts",
                contents: source.replace(
                  boundary,
                  `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);\n${boundary}`,
                ),
              };
            });
            builder.onLoad({ filter: /src\/tui\/app\.ts$/ }, () => ({
              loader: "ts",
              contents:
                'import { writeFileSync } from "node:fs"; import { join } from "node:path"; export async function runTuiApp(opts) { writeFileSync(join(process.env.HOME, "app-started"), opts.dashboard.doctorSummary); await new Promise(resolve => { const stop = opts.callbacks.onSubscribeDashboard(model => { if (model.doctorSummary === "doctor unavailable") { writeFileSync(join(process.env.HOME, "app-updated"), model.doctorSummary); stop?.(); resolve(); } }, () => {}); }); }',
            }));
          },
        },
      ],
    });
    expect(build.success).toBe(true);
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      child = Bun.spawn([binary, "--config", config, "tui"], {
        cwd: home,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, HOME: home, REVU_STATE_PATH: state, PI_OAUTH_CALLBACK_HOST: "127.0.0.1" },
      });
      const until = Date.now() + 5000;
      while (!existsSync(join(home, "worker-heartbeat")) || !existsSync(join(home, "parent-ready"))) {
        if (child.exitCode !== null) throw new Error(await new Response(child.stderr).text());
        if (Date.now() > until) throw new Error("SDK inspection barrier timeout");
        await Bun.sleep(10);
      }
      child.kill(signal);
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(code).toBe(0);
      expect(child.signalCode).toBeNull();
      expect(out + err).not.toContain("ordinary doctor failure");
      expect(existsSync(state)).toBe(true);
      expect(readFileSync(join(home, "app-started"), "utf8")).toBe("doctor: no data");
      expect(existsSync(join(home, "later-check"))).toBe(false);
      const last = readFileSync(join(home, "worker-heartbeat"), "utf8");
      await Bun.sleep(100);
      expect(readFileSync(join(home, "worker-heartbeat"), "utf8")).toBe(last);
      rmSync(join(home, "worker-heartbeat"));
      rmSync(join(home, "parent-ready"));
    }
    child = Bun.spawn([binary, "--config", config, "tui"], {
      cwd: home,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: home, REVU_STATE_PATH: state, REVU_TEST_DOCTOR_FAILURE: "1" },
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(code).toBe(0);
    expect(out + err).not.toContain("ordinary doctor failure");
    expect(existsSync(state)).toBe(true);
    expect(readFileSync(join(home, "app-updated"), "utf8")).toBe("doctor unavailable");
  } finally {
    if (child && child.exitCode === null) {
      child.kill("SIGKILL");
      await child.exited;
    }
    rmSync(home, { recursive: true, force: true });
  }
}, 60000);
