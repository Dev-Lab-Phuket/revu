import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BunPlugin } from "bun";
import { runDoctor } from "../src/cli/doctor.ts";
import { inspectIsolatedCodexSdk } from "../src/runner/codex-isolation.ts";
import { codexFixture } from "./helpers/codex-fixture.ts";

const root = join(import.meta.dir, "..");

const filesystem: BunPlugin = {
  name: "offline-sandbox-metadata",
  setup(builder) {
    // Bun 1.4.4 resolves builtins before onResolve. Rewrite only this module's
    // fs import so compiled tests actually install the narrow fixture view.
    builder.onLoad({ filter: /[/\\]src[/\\]runner[/\\]codex-credentials\.ts$/ }, async (args) => {
      const source = await Bun.file(args.path).text();
      const specifier = 'from "node:fs"';
      if (source.split(specifier).length !== 2) throw new Error("Expected one credential fs import");
      return {
        contents: source.replace(
          specifier,
          `from ${JSON.stringify(join(root, "test/fixtures/codex-binary-filesystem.ts"))}`,
        ),
        loader: "ts",
      };
    });
  },
};
test("same-source compiled Codex owner diagnostics and fake deep transport from unrelated CWD", async () => {
  const home = codexFixture("codex-deep-binary-");
  try {
    const output = join(home, "probe");
    const file = join(home, "private", "credentials.json");
    mkdirSync(join(home, "private"), { mode: 0o700 });
    const access = `header.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "ACCOUNT_CANARY" } }))}.signature`;
    writeFileSync(
      file,
      JSON.stringify({ access, refresh: "REFRESH_CANARY", expires: Date.now() + 3600000 }),
      { mode: 0o600 },
    );
    const build = await Bun.build({
      root,
      entrypoints: [
        join(root, "test/fixtures/codex-doctor-binary.ts"),
        join(root, "src/runner/codex-oauth-worker.ts"),
        join(root, "src/runner/codex-transport-worker.ts"),
      ],
      external: ["@receptron/laya", "onnxruntime-node"],
      compile: { outfile: output },
      plugins: [
        filesystem,
        {
          name: "offline-owner-probe",
          setup(builder) {
            builder.onResolve({ filter: /codex-sdk\.ts$/ }, (args) =>
              args.importer.endsWith("codex-transport-worker.ts")
                ? { path: join(root, "test/fixtures/codex-doctor-native.ts") }
                : undefined,
            );
            builder.onResolve({ filter: /^@mariozechner\/pi-ai\/openai-codex-responses$/ }, () => ({
              path: join(root, "test/fixtures/codex-probe-sdk.ts"),
            }));
          },
        },
      ],
    });
    expect(build.success).toBe(true);
    for (const mode of ["inspect", "local", "deep", "ci", "no-opt-in"]) {
      const proc = Bun.spawn([output, mode, file], {
        cwd: home,
        env: {
          ...process.env,
          HOME: home,
          NODE_PATH: "",
          REVU_LIVE_OPENAI_CODEX: mode === "no-opt-in" ? "" : "1",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(code).toBe(0);
      expect(err).toBe("");
      expect(out).not.toContain("CANARY");
      expect(out).not.toContain(access);
      const checks = JSON.parse(out);
      if (mode === "inspect") expect(checks).toEqual(await inspectIsolatedCodexSdk());
      else if (mode === "deep") {
        const check = checks.find((check: { name: string }) => check.name === "codex-deep:sub");
        expect(check.status).toBe("pass");
        expect(check.detail).toContain("latency_ms=");
        expect(checks.find((check: { name: string }) => check.name === "codex-deep:sub").detail).toContain(
          '"input":0',
        );
        expect(out).toContain("no fallback");
      } else if (mode !== "local") expect(out).toContain("not dispatched");
      else expect(out).toContain("cooldown=none");
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 60000);
for (const fakeSdk of [false, true])
  test(`embedded inference worker, parent isolation and cleanup ${fakeSdk}`, async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "codex-inference-binary-"));
    try {
      const output = join(sandbox, "revu-inference");
      const build = await Bun.build({
        root,
        entrypoints: [
          join(root, "test/fixtures/codex-inference-binary.ts"),
          join(root, "src/runner/codex-transport-worker.ts"),
        ],
        compile: { outfile: output },
        plugins: [
          {
            name: "offline-inference-boundary",
            setup(builder) {
              builder.onResolve({ filter: /codex-sdk\.ts$/ }, (args) =>
                args.importer.endsWith("codex-transport-worker.ts")
                  ? { path: join(root, "test/fixtures/codex-inference-native.ts") }
                  : undefined,
              );
              if (!fakeSdk)
                builder.onResolve({ filter: /^@mariozechner\/pi-ai\/openai-codex-responses$/ }, (args) =>
                  args.importer.endsWith("codex-inference-observer.ts")
                    ? undefined
                    : {
                        path: join(root, "test/fixtures/codex-inference-observer.ts"),
                      },
                );
              if (fakeSdk)
                builder.onResolve({ filter: /^@mariozechner\/pi-ai\/openai-codex-responses$/ }, () => ({
                  path: join(root, "test/fixtures/codex-inference-sdk.ts"),
                }));
            },
          },
        ],
      });
      expect(build.success).toBe(true);
      for (const mode of fakeSdk
        ? ["retry"]
        : [
            "ok",
            "missing",
            "late",
            "sse-auth",
            "redirect",
            "trailing",
            "hang",
            "secret",
            "account-secret",
            "account-signature",
            "account-signature-backslash",
            "account-signature-quote",
            "empty-item-id",
            "empty-call-id",
            "no-response-completed",
            "no-response-done",
            "no-response-incomplete",
            "account-arguments",
            "late-stream",
          ]) {
        const started = Date.now();
        const proc = Bun.spawn([output, mode], {
          cwd: sandbox,
          env: { ...process.env, NODE_PATH: "" },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [out, err, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        expect(code).toBe(0);
        expect(err).toBe("");
        expect(out).not.toContain("fake-token-secret");
        expect(out).not.toContain("fake-account");
        expect(out).not.toContain("header.");
        const value = JSON.parse(out);
        if (mode === "ok" || mode === "missing") {
          expect(value).toMatchObject({ kind: "success" });
          expect(value.usage.complete).toBe(false);
          expect(value.message.content[0].thinkingSignature).toContain("opaque-encrypted");
          expect(value.message.content[1].textSignature).toContain("msg_1");
          expect(value.message.content[2].id).toBe("call_1|fc_1");
          expect(value.message.usage.cost.total).toBe(0);
          if (mode === "ok")
            expect(value.usage).toMatchObject({ input: 0, cache_read: 20, output: 20, reasoning: 10 });
        } else
          expect(value.code).toBe(
            (
              {
                retry: "http",
                late: "policy",
                "sse-auth": "auth",
                redirect: "redirect",
                trailing: "protocol",
                hang: "abort",
                secret: "protocol",
                "account-secret": "protocol",
                "account-signature": "protocol",
                "account-signature-backslash": "protocol",
                "account-signature-quote": "protocol",
                "empty-item-id": "protocol",
                "empty-call-id": "protocol",
                "no-response-completed": "protocol",
                "no-response-done": "protocol",
                "no-response-incomplete": "protocol",
                "account-arguments": "protocol",
                "late-stream": "policy",
              } as Record<string, string>
            )[mode],
          );
        if (mode !== "ok" && mode !== "missing") expect(value).not.toHaveProperty("message");
        if (mode === "late-stream") expect(value.usage).toMatchObject({ input: 0, output: 30 });
        if (mode === "hang") expect(value.usage).toMatchObject({ input: 0, output: 20, reasoning: 10 });
        expect(Date.now() - started).toBeLessThan(4500);
      }
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  }, 60000);

test("compiled auth help/status/logout and same-source offline owner login", async () => {
  const home = codexFixture("codex-cli-binary-");
  try {
    const cli = join(home, "revu");
    const login = join(home, "login");
    const external = ["@receptron/laya", "onnxruntime-node"];
    const build = await Bun.build({
      root,
      entrypoints: [
        join(root, "src/cli/index.ts"),
        join(root, "src/runner/codex-oauth-worker.ts"),
        join(root, "src/runner/codex-transport-worker.ts"),
      ],
      external,
      plugins: [filesystem],
      compile: { outfile: cli },
    });
    expect(build.success).toBe(true);
    const stub = await Bun.build({
      root,
      entrypoints: [
        join(root, "test/fixtures/codex-auth-cli.ts"),
        join(root, "src/runner/codex-oauth-worker.ts"),
      ],
      compile: { outfile: login },
      plugins: [
        filesystem,
        {
          name: "offline-oauth",
          setup(builder) {
            builder.onResolve({ filter: /^@mariozechner\/pi-ai\/oauth$/ }, () => ({
              path: join(root, "test/fixtures/codex-sdk.ts"),
            }));
          },
        },
      ],
    });
    expect(stub.success).toBe(true);
    const invoke = async (binary: string, args: string[]) => {
      const child = Bun.spawn([binary, ...args], {
        cwd: realpathSync(home),
        env: {
          ...process.env,
          HOME: home,
          XDG_CONFIG_HOME: join(home, ".config"),
          NODE_PATH: "",
          PI_OAUTH_CALLBACK_HOST: "127.0.0.1",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(out + err).not.toContain("fake-rotated");
      expect(out + err).not.toContain("fake-access");
      expect(out + err).not.toContain("secret-code-pkce-state-token");
      expect(out + err).not.toContain("fake-account");
      return { out, err, code };
    };
    const diagnosis = await invoke(cli, ["doctor", "--config", join(home, "missing.toml")]);
    const source = await runDoctor({
      loadConfig: async () => {
        throw new Error("missing config");
      },
    });
    const sdk = source.checks.find((check) => check.name === "sdk:openai-codex");
    expect(sdk?.status).toBe("pass");
    expect(diagnosis.out).toContain(sdk?.detail as string);
    expect(diagnosis.out).toContain("unofficial subscription access; may change or stop working");
    expect((await invoke(cli, ["auth", "--help"])).out).toContain("login");
    const before = await invoke(cli, ["auth", "status"]);
    expect(before.code).toBe(0);
    expect(before.out).toContain("not logged in");
    expect((await invoke(cli, ["auth", "login", "openai-codex"])).code).toBe(1);
    const signed = await invoke(login, []);
    expect(signed.code).toBe(0);
    expect(signed.out).toContain("separate session");
    const after = await invoke(cli, ["auth", "status", "openai-codex"]);
    expect(after.code).toBe(0);
    expect(after.out).toContain("logged in");
    expect(after.out).toContain("expiry");
    for (let i = 0; i < 2; i++) expect((await invoke(cli, ["auth", "logout", "openai-codex"])).code).toBe(0);
    expect((await invoke(cli, ["auth", "status", "other"])).code).toBe(1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 60000);

for (const stub of [false, true])
  test(stub
    ? "same production source embeds fake OAuth without CWD package discovery"
    : "compiled import-only diagnostics use real public SDK", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "codex-binary-"));
    try {
      const output = join(sandbox, "revu-auth");
      const build = await Bun.build({
        root,
        entrypoints: [
          join(root, "test/fixtures/codex-binary.ts"),
          join(root, "src/runner/codex-oauth-worker.ts"),
        ],
        compile: { outfile: output },
        plugins: stub
          ? [
              {
                name: "offline-sdk",
                setup(builder) {
                  builder.onResolve({ filter: /^@mariozechner\/pi-ai\/oauth$/ }, () => ({
                    path: join(root, "test/fixtures/codex-sdk.ts"),
                  }));
                },
              },
            ]
          : [],
      });
      expect(build.success).toBe(true);
      for (const operation of stub ? ["refresh", "login", "failure", "timeout"] : ["inspect"]) {
        const proc = Bun.spawn([output, operation], {
          cwd: sandbox,
          env: { ...process.env, NODE_PATH: "", PI_OAUTH_CALLBACK_HOST: "127.0.0.1" },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        expect(stderr).toBe("");
        expect(code).toBe(0);
        const value = JSON.parse(stdout);
        if (stub && operation === "failure") expect(value.error).toBe("Codex OAuth failed");
        else if (stub && operation === "timeout") expect(value.error).toBe("Codex OAuth timed out");
        else if (stub) expect(value.refresh).toBe("fake-rotated");
        else {
          expect(value.version).toBe("0.73.1");
          expect(value.oauth).toBe(true);
          expect(value.providers).toEqual(["openai-codex"]);
        }
      }
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  }, 60000);
