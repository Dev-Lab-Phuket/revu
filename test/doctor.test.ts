import { expect, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODEX_STORAGE_DIAGNOSTIC, createDefaultCodexAuth } from "../src/cli/auth.ts";
import { type DoctorCheck, checkCodexEndpoints, runDoctor } from "../src/cli/doctor.ts";
import { CodexOAuthCancelled } from "../src/runner/codex-isolation.ts";
import { CodexTransportError, emptyCodexUsage } from "../src/runner/codex-raw-response.ts";
import { codexCoordinator } from "../src/runner/codex-route.ts";

test("Codex endpoint diagnostics and deep probes obey local guards, admission and single dispatch", async () => {
  const home = codexFixture("doctor-transport-");
  const file = join(home, "private", "credentials.json");
  try {
    await mkdir(join(home, "private"), { mode: 0o700 });
    await writeFile(
      file,
      JSON.stringify({ access: "ACCESS_CANARY", refresh: "REFRESH_CANARY", expires: Date.now() + 3600000 }),
      { mode: 0o600 },
    );
    const config = ConfigSchema.parse({
      engine: {
        direct: {
          endpoints: {
            sub: { transport: "openai-codex", auth_file: file, model_map: { "openai/probe": "gpt-5.4" } },
            paid: {
              transport: "openai-compatible",
              base_url: "https://paid.invalid",
              api_key_env: "FAKE_PAID_KEY",
            },
          },
          models: { "openai/**": "sub" },
          fallback: { sub: "paid" },
        },
      },
    });
    let calls = 0;
    let refreshes = 0;
    const deps = {
      codexEndpoints: ["sub", "sub"],
      ci: false,
      liveCodex: true,
      codexOAuth: async () => {
        refreshes++;
        throw new Error("OAUTH_CANARY");
      },
      codexInference: async (
        request: import("../src/runner/codex-worker-protocol.ts").CodexInferenceRequest,
      ) => {
        calls++;
        expect(request.tools).toEqual([]);
        expect(request.toolChoice).toBe("none");
        expect(request.model).toBe("gpt-5.4");
        expect(request.messages).toHaveLength(1);
        throw new CodexTransportError("network", emptyCodexUsage());
      },
    };
    const inspect = async (extra = {}) => {
      const checks: DoctorCheck[] = [];
      await checkCodexEndpoints(checks, config, { ...deps, ...extra });
      return checks;
    };
    const local = await inspect();
    expect(JSON.stringify(local)).toContain("expiry");
    expect(JSON.stringify(local)).toContain("0600");
    expect(JSON.stringify(local)).toContain("max_concurrency=2");
    expect(JSON.stringify(local)).toContain("cooldown=none");
    expect(JSON.stringify(local)).toContain("backend acceptance unverified");
    expect(calls).toBe(0);
    expect(refreshes).toBe(0);
    for (const extra of [
      { liveCodex: false },
      { ci: true },
      { codexEndpoints: [] },
      { codexContext: { kind: "hosted" } },
      { codexContext: { kind: "multi-user" } },
      { codexContext: { kind: "on-behalf" } },
    ]) {
      const checks = await inspect({ deep: true, ...extra });
      expect(JSON.stringify(checks)).toMatch(/not dispatched|refused/);
    }
    expect(calls).toBe(0);
    const failed = await inspect({ deep: true });
    expect(calls).toBe(1);
    expect(refreshes).toBe(0);
    expect(JSON.stringify(failed)).toContain("no retry or fallback");
    expect(JSON.stringify(failed)).not.toContain("CANARY");
    const message = {
      role: "assistant" as const,
      api: "openai-codex-responses" as const,
      provider: "openai-codex",
      model: "gpt-5.4",
      content: [{ type: "text" as const, text: "OK" }],
      stopReason: "stop" as const,
      timestamp: 1,
      usage: {
        input: 10,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 12,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    const success = await inspect({
      deep: true,
      codexInference: async () => {
        calls++;
        return { kind: "success" as const, message, usage: { ...emptyCodexUsage(), input: 10, output: 2 } };
      },
    });
    const successCheck = success.find((check) => check.name === "codex-deep:sub");
    expect(successCheck?.status).toBe("pass");
    expect(successCheck?.detail).toContain("latency_ms=");
    expect(JSON.stringify(success)).toContain("billing=subscription");
    expect(calls).toBe(2);
    const rejected = await inspect({
      deep: true,
      codexInference: async () => {
        calls++;
        throw new CodexTransportError("auth");
      },
    });
    expect(calls).toBe(3);
    expect(refreshes).toBe(1);
    expect(JSON.stringify(rejected)).not.toContain("CANARY");
    const secret = await inspect({
      deep: true,
      codexInference: async () => ({
        kind: "success" as const,
        message: { ...message, content: [{ type: "text" as const, text: "ACCESS_CANARY" }] },
        usage: emptyCodexUsage(),
      }),
    });
    expect(secret.find((check) => check.name === "codex-deep:sub")?.status).toBe("fail");
    expect(JSON.stringify(secret)).not.toContain("CANARY");
    const endpoint = config.engine.direct?.endpoints.sub;
    if (endpoint?.transport !== "openai-codex") throw new Error("fixture");
    await codexCoordinator(endpoint, config, { kind: "owner-local" }).observeExhaustion(
      "known",
      Date.now() + 60000,
    );
    const limited = await inspect({ deep: true });
    expect(JSON.stringify(limited)).toContain("cooldown=known");
    expect(calls).toBe(3);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
for (const refreshSucceeds of [false, true])
  test(`Codex deep probe retains auth-error usage when reactive refresh ${refreshSucceeds ? "succeeds without retrying inference" : "fails"}`, async () => {
    const home = codexFixture("doctor-auth-probe-");
    const file = join(home, "private", "credentials.json");
    try {
      await mkdir(join(home, "private"), { mode: 0o700 });
      await writeFile(
        file,
        JSON.stringify({
          access: "ACCESS_CANARY",
          refresh: "REFRESH_CANARY",
          expires: Date.now() + 3600000,
        }),
        { mode: 0o600 },
      );
      const config = ConfigSchema.parse({
        engine: {
          direct: {
            endpoints: {
              sub: { transport: "openai-codex", auth_file: file, model_map: { "openai/probe": "gpt-5.4" } },
              paid: {
                transport: "openai-compatible",
                base_url: "https://paid.invalid",
                api_key_env: "FAKE_KEY",
              },
            },
            models: { "openai/**": "sub" },
            fallback: { sub: "paid" },
          },
        },
      });
      const usage = { input: 123, cache_read: 17, cache_write: 0, output: 5, reasoning: 3, complete: false };
      let calls = 0;
      let refreshes = 0;
      const checks: DoctorCheck[] = [];
      await checkCodexEndpoints(checks, config, {
        deep: true,
        ci: false,
        liveCodex: true,
        codexEndpoints: ["sub"],
        codexOAuth: async () => {
          refreshes++;
          if (!refreshSucceeds) throw new Error("OAUTH_CANARY");
          return {
            access: "ROTATED_ACCESS_CANARY",
            refresh: "ROTATED_REFRESH_CANARY",
            expires: Date.now() + 3600000,
          };
        },
        codexInference: async () => {
          calls++;
          if (calls === 1) throw new CodexTransportError("auth", usage, 401);
          // This would succeed if the doctor's single-inference fuse were removed.
          return {
            kind: "success",
            usage: emptyCodexUsage(),
            message: {
              role: "assistant",
              api: "openai-codex-responses",
              provider: "openai-codex",
              model: "gpt-5.4",
              content: [{ type: "text", text: "OK" }],
              stopReason: "stop",
              timestamp: 1,
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
            },
          };
        },
      });
      const probe = checks.find((check) => check.name === "codex-deep:sub");
      expect(calls).toBe(1);
      expect(refreshes).toBe(1);
      expect(probe?.status).toBe("fail");
      expect(probe?.detail).toContain(`probe failed: ${refreshSucceeds ? "policy" : "auth"}`);
      expect(probe?.detail).toContain(`usage=${JSON.stringify(usage)}`);
      expect(probe?.detail).toContain("no retry or fallback");
      expect(JSON.stringify(checks)).not.toContain("CANARY");
      expect(JSON.stringify(checks)).not.toContain(file);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

for (const signal of ["SIGINT", "SIGTERM"] as const)
  test(`Codex deep probe ${signal} drains and cancels all remaining diagnostics`, async () => {
    const home = codexFixture("doctor-cancel-probe-");
    const file = join(home, "private", "credentials.json");
    const started = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const drain = Promise.withResolvers<void>();
    const listeners = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    let pending: Promise<unknown> | undefined;
    try {
      await mkdir(join(home, "private"), { mode: 0o700 });
      await writeFile(
        file,
        JSON.stringify({
          access: "ACCESS_CANARY",
          refresh: "REFRESH_CANARY",
          expires: Date.now() + 3600000,
        }),
        { mode: 0o600 },
      );
      const endpoint = {
        transport: "openai-codex",
        auth_file: file,
        max_concurrency: 1,
        model_map: { "openai/probe": "gpt-5.4" },
      };
      const config = ConfigSchema.parse({
        memory: { provider: "file" },
        engine: {
          direct: { endpoints: { first: endpoint, second: endpoint }, models: { "openai/**": "first" } },
        },
      });
      let calls = 0;
      let refreshes = 0;
      let diagnostics = 0;
      let settled = false;
      const outcome = runDoctor({
        loadConfig: async () => config,
        codexAuthFactory: () => createDefaultCodexAuth({ home }),
        codexSdkInspect: async () => ({ version: "0.73.1", oauth: true, providers: ["openai-codex"] }),
        deep: true,
        ci: false,
        liveCodex: true,
        codexEndpoints: ["first", "second"],
        codexOAuth: async () => {
          refreshes++;
          throw new Error("OAUTH_CANARY");
        },
        codexInference: async (_request, options) => {
          calls++;
          if (calls === 1) {
            const onAbort = () => aborted.resolve();
            options?.signal?.addEventListener("abort", onAbort, { once: true });
            started.resolve();
            await aborted.promise;
            // Model the isolated worker's asynchronous termination before lease release.
            await drain.promise;
            options?.signal?.removeEventListener("abort", onAbort);
          }
          throw new CodexTransportError("abort");
        },
        runnerCheck: async () => {
          diagnostics++;
          return { ok: true, detail: "offline" };
        },
        contextFactory: () => ({ check: async () => ({ ok: true, detail: "offline" }) }),
        gh: async () => ({ ok: true, detail: "offline" }),
      }).then(
        () => {
          settled = true;
          return undefined;
        },
        (error: unknown) => {
          settled = true;
          return error;
        },
      );
      pending = outcome;
      await started.promise;
      process.emit(signal);
      await aborted.promise;
      expect(settled).toBe(false);
      expect(calls).toBe(1);
      const configured = config.engine.direct?.endpoints.first;
      if (configured?.transport !== "openai-codex") throw new Error("fixture");
      const coordinator = codexCoordinator(configured, config, { kind: "owner-local" });
      // A zero timeout is a single non-waiting attempt, not an elapsed-time
      // assertion about the filesystem validations performed during admission.
      let premature = false;
      await expect(
        coordinator.withRequest(
          () => {
            premature = true;
          },
          { timeoutMs: 0 },
        ),
      ).rejects.toThrow("Timed out waiting for subscription request slot");
      expect(premature).toBe(false);
      drain.resolve();
      const error = await outcome;
      expect(error).toBeInstanceOf(CodexOAuthCancelled);
      expect((error as CodexOAuthCancelled).exitCode).toBe(signal === "SIGINT" ? 130 : 143);
      expect(calls).toBe(1);
      expect(refreshes).toBe(0);
      expect(diagnostics).toBe(0);
      expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(listeners);
      // The same immediate attempt now succeeds: capacity one was really released.
      let admitted = false;
      await coordinator.withRequest(
        () => {
          admitted = true;
        },
        { timeoutMs: 0 },
      );
      expect(admitted).toBe(true);
    } finally {
      drain.resolve();
      await pending;
      await rm(home, { recursive: true, force: true });
    }
  });

import { ConfigSchema, defaultConfigDir } from "../src/config.ts";
import { CHUNK_CACHE_FORMAT_VERSION } from "../src/input/chunk-cache.ts";
import { documentationPolicyDigest } from "../src/stages/documentation.ts";
import { StateDb } from "../src/state/db.ts";
import { codexFixture } from "./helpers/codex-fixture.ts";

test("doctor Codex checks are local, optional, permission-safe and never authenticate or infer", async () => {
  const home = codexFixture("doctor-codex-");
  try {
    const auth = createDefaultCodexAuth({ home, repositoryRoots: [] });
    const forbidden = [spyOn(auth, "login"), spyOn(auth, "logout"), spyOn(auth, "task")];
    let inferenceCalls = 0;
    let sdkInspections = 0;
    const deps = {
      loadConfig: async () => ConfigSchema.parse({ memory: { provider: "file" } }),
      gh: async () => ({ ok: true, detail: "ok" }),
      runnerCheck: async () => ({ ok: true, detail: "ok" }),
      codexAuthFactory: () => auth,
      probeRunner: () => {
        inferenceCalls++;
        throw new Error("INFERENCE_CANARY");
      },
      codexSdkInspect: async () => {
        sdkInspections++;
        return { version: "0.73.1" as const, oauth: true as const, providers: ["openai-codex" as const] };
      },
    };
    const absent = await runDoctor(deps);
    expect(absent.ok).toBe(true);
    expect(absent.checks.find((c) => c.name === "auth:openai-codex")?.detail).toContain("not logged in");
    expect(absent.checks.find((c) => c.name === "sdk:openai-codex")?.status).toBe("pass");
    const directory = join(home, ".config/revu/auth-owner");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, "openai-codex.json");
    await writeFile(
      file,
      JSON.stringify({
        access: "ACCESS_CANARY",
        refresh: "REFRESH_CANARY",
        accountId: "ACCOUNT_CANARY-1234",
        expires: 1,
      }),
      { mode: 0o600 },
    );
    const expired = await runDoctor(deps);
    expect(expired.ok).toBe(true);
    expect(expired.text).toContain("expired");
    expect(expired.text).toContain("0600");
    expect(expired.text).toContain("…1234");
    expect(expired.text).not.toContain("CANARY");
    expect(expired.checks.find((c) => c.name === "auth:openai-codex")?.status).toBe("warn");
    expect(sdkInspections).toBe(2);
    const missingSdk = await runDoctor({
      ...deps,
      codexSdkInspect: async () => {
        throw new Error("SDK_SECRET_CANARY");
      },
    });
    expect(missingSdk.ok).toBe(true);
    expect(missingSdk.checks.find((c) => c.name === "sdk:openai-codex")?.status).toBe("warn");
    expect(missingSdk.text).not.toContain("CANARY");
    expect(inferenceCalls).toBe(0);
    for (const call of forbidden) {
      expect(call).not.toHaveBeenCalled();
      call.mockRestore();
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("doctor refuses unsafe storage independently of credential expiry", async () => {
  const home = codexFixture("doctor-permissions-");
  try {
    const directory = join(home, ".config/revu/auth-owner");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, "openai-codex.json");
    await writeFile(
      file,
      JSON.stringify({ access: "ACCESS_CANARY", refresh: "REFRESH_CANARY", expires: 2000 }),
      { mode: 0o600 },
    );
    const deps = {
      loadConfig: async () => ConfigSchema.parse({ memory: { provider: "file" } }),
      gh: async () => ({ ok: true, detail: "offline" }),
      runnerCheck: async () => ({ ok: true, detail: "offline" }),
      codexAuthFactory: () => createDefaultCodexAuth({ home }),
      codexSdkInspect: async () => ({
        version: "0.73.1" as const,
        oauth: true as const,
        providers: ["openai-codex" as const],
      }),
      now: () => 1000,
    };
    const valid = await runDoctor(deps);
    expect(valid.checks.find((c) => c.name === "auth:openai-codex")?.status).toBe("pass");
    expect(valid.text).not.toContain("CANARY");
    await chmod(file, 0o644);
    expect((await stat(file)).mode & 0o777).toBe(0o644);
    const unsafe = await runDoctor(deps);
    expect(unsafe.ok).toBe(true);
    expect(unsafe.checks.find((c) => c.name === "auth:openai-codex")).toEqual({
      name: "auth:openai-codex",
      status: "warn",
      detail: CODEX_STORAGE_DIAGNOSTIC,
    });
    expect(unsafe.text).not.toContain("CANARY");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("doctor reports required failures as non-ok and optional hindsight as warning", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-doctor-"));
  try {
    const result = await runDoctor({
      loadConfig: async () =>
        ConfigSchema.parse({
          memory: { provider: "hindsight" },
        }),
      gh: async () => ({ ok: false, detail: "not logged in" }),
      runnerCheck: async () => ({ ok: true, detail: "isolated" }),
      hindsightCheck: async () => ({ ok: false, detail: "down" }),
      state: {
        runAccounting: () => ({
          since: "2026-01-01T00:00:00.000Z",
          count: 0,
          completed: 0,
          tokens: 0,
          cached_input_tokens: 0,
          findings: 0,
          byMode: {
            pr: { count: 0, completed: 0, tokens: 0, cached_input_tokens: 0, findings: 0 },
            branch: { count: 0, completed: 0, tokens: 0, cached_input_tokens: 0, findings: 0 },
            staged: { count: 0, completed: 0, tokens: 0, cached_input_tokens: 0, findings: 0 },
          },
        }),
        close: () => {},
      },
    });
    expect(result.ok).toBe(false);
    expect(result.checks.find((c) => c.name === "gh")?.status).toBe("fail");
    expect(result.checks.find((c) => c.name === "hindsight")?.status).toBe("warn");
    expect(result.checks.find((c) => c.name === "mcp")).toBeUndefined();
    expect(result.text).toContain("runs 7d");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor succeeds with Direct runner and no legacy engine checks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-doctor-"));
  try {
    const result = await runDoctor({
      loadConfig: async () => ConfigSchema.parse({ hindsight: { enabled: false } }),
      gh: async () => ({ ok: true, detail: "ok" }),
      runnerCheck: async () => ({ ok: true, detail: "isolated" }),
      state: {
        runAccounting: () => ({
          since: "2026-01-01T00:00:00.000Z",
          count: 1,
          completed: 1,
          tokens: 4,
          cached_input_tokens: 3,
          findings: 2,
          cost_usd: 1.25,
          cost_complete: true,
          byMode: {
            pr: { count: 1, completed: 1, tokens: 4, cached_input_tokens: 3, findings: 2 },
            branch: { count: 0, completed: 0, tokens: 0, cached_input_tokens: 0, findings: 0 },
            staged: { count: 0, completed: 0, tokens: 0, cached_input_tokens: 0, findings: 0 },
          },
        }),
        close: () => {},
      },
    });
    expect(result.ok).toBe(true);
    expect(result.text).toContain("cost $1.25");
    expect(result.text).not.toContain("tokens 4");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor catches thrown checks into structured checks", async () => {
  const result = await runDoctor({
    loadConfig: async () => ConfigSchema.parse({ memory: { provider: "hindsight" } }),
    gh: async () => {
      throw new Error("gh missing");
    },
    runnerCheck: async () => {
      throw new Error("runner unavailable");
    },
    hindsightCheck: async () => {
      throw new Error("hindsight down");
    },
    stateOpen: async () => {
      throw new Error("state bad");
    },
  });
  expect(result.ok).toBe(false);
  expect(result.checks.map((c) => [c.name, c.status])).toContainEqual(["gh", "fail"]);
  expect(result.checks.map((c) => [c.name, c.status])).toContainEqual(["runner", "fail"]);
  expect(result.checks.map((c) => [c.name, c.status])).toContainEqual(["hindsight", "warn"]);
  expect(result.checks.map((c) => [c.name, c.status])).toContainEqual(["accounting", "warn"]);
});

test("doctor reports live stalled and temp worktree candidates without deletion", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-doctor-"));
  try {
    const candidate = join(dir, "revu-worktree-old");
    await mkdir(candidate);
    const result = await runDoctor({
      loadConfig: async () => ConfigSchema.parse({ memory: { provider: "file" } }),
      gh: async () => ({ ok: true, detail: "ok" }),
      runnerCheck: async () => ({ ok: true, detail: "isolated" }),
      tempDir: dir,
      state: {
        runAccounting: () => ({
          since: "2026-01-01T00:00:00.000Z",
          count: 1,
          completed: 0,
          tokens: 0,
          cached_input_tokens: 0,
          findings: 0,
          byMode: {
            pr: { count: 1, completed: 0, tokens: 0, cached_input_tokens: 0, findings: 0 },
            branch: { count: 0, completed: 0, tokens: 0, cached_input_tokens: 0, findings: 0 },
            staged: { count: 0, completed: 0, tokens: 0, cached_input_tokens: 0, findings: 0 },
          },
        }),
        inFlightRuns: () => [
          {
            id: "live",
            repo: "owner/name",
            pr: null,
            mode: "branch",
            started_at: "",
            updated_at: "",
            planned: 0,
            completed: 1,
            pid: 1,
            age_ms: 1000,
            updated_age_ms: 1000,
            mean_task_ms: null,
            stalled: false,
          },
          {
            id: "stalled",
            repo: "owner/name",
            pr: 1,
            mode: "pr",
            started_at: "",
            updated_at: "",
            planned: 2,
            completed: 1,
            pid: 2,
            age_ms: 10000,
            updated_age_ms: 7000,
            mean_task_ms: 2000,
            stalled: true,
          },
        ],
        close: () => {},
      },
    });
    expect(result.checks.find((c) => c.name === "in-flight:live")?.detail).toContain("progress 1");
    expect(result.checks.find((c) => c.name === "in-flight:stalled")?.status).toBe("warn");
    expect(result.checks.find((c) => c.name === "orphan-worktrees")?.detail).toContain(candidate);
    expect(result.checks.find((c) => c.name === "orphan-worktrees")?.detail).toContain(
      "revu prune --dry-run",
    );
    await expect(stat(candidate)).resolves.toBeDefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor warns but completes when worktree candidate discovery fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-doctor-"));
  try {
    const result = await runDoctor({
      loadConfig: async () => ConfigSchema.parse({ memory: { provider: "file" } }),
      gh: async () => ({ ok: true, detail: "ok" }),
      runnerCheck: async () => ({ ok: true, detail: "isolated" }),
      tempDir: join(dir, "missing"),
      state: {
        runAccounting: () => ({
          since: "2026-01-01T00:00:00.000Z",
          count: 0,
          completed: 0,
          tokens: 0,
          cached_input_tokens: 0,
          findings: 0,
          byMode: {
            pr: { count: 0, completed: 0, tokens: 0, cached_input_tokens: 0, findings: 0 },
            branch: { count: 0, completed: 0, tokens: 0, cached_input_tokens: 0, findings: 0 },
            staged: { count: 0, completed: 0, tokens: 0, cached_input_tokens: 0, findings: 0 },
          },
        }),
        close: () => {},
      },
    });
    expect(result.checks.find((c) => c.name === "accounting")?.status).toBe("pass");
    expect(result.checks.find((c) => c.name === "orphan-worktrees")).toMatchObject({
      status: "warn",
      detail: expect.stringContaining("candidate discovery failed"),
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function appConfig(engine: string) {
  return ConfigSchema.parse({
    github: { auth: "app", app_id: 1, private_key_path: `${engine}/app.pem` },
  });
}

function fakeStat(mode = 0o600, file = true) {
  return async () => ({ mode, isFile: () => file, isDirectory: () => !file }) as never;
}

function fakeAuth(fail: Partial<Record<string, string>> = {}) {
  return {
    appJwt: async () => {
      if (fail.jwt) throw new Error(fail.jwt);
      return "jwt-secret";
    },
    appIdentity: async () => {
      if (fail.app) throw new Error(fail.app);
      return {
        id: 1,
        name: "Revu",
        external_url: "https://revu.dev",
        html_url: "https://github.com/apps/revu",
      };
    },
    resolveInstallation: async (repo: string) => {
      if (fail.install?.includes(repo)) throw new Error(fail.install);
      return 123;
    },
    installationPermissions: async () => ({ contents: "write", pull_requests: "write" }),
    tokenForRepo: async (repo: string) => {
      if (fail.token?.includes(repo)) throw new Error(fail.token);
      return "token-secret";
    },
    repoReadProbe: async (_owner: string, repo: string) => {
      if (fail.read?.includes(repo)) throw new Error(fail.read);
      return { full_name: repo };
    },
  };
}

async function git(cwd: string, args: string[]) {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (code) throw new Error(stderr.trim());
}

async function repoWithOrigin(dir: string, origin: string) {
  await mkdir(dir);
  await git(dir, ["init"]);
  await git(dir, ["remote", "add", "origin", origin]);
}

test("doctor gh auth mode does not call app auth", async () => {
  const result = await runDoctor({
    loadConfig: async () => ConfigSchema.parse({ github: { auth: "gh" } }),
    gh: async (args) => ({ ok: true, detail: args.join(" ") }),
    runnerCheck: async () => ({ ok: true, detail: "isolated" }),
    authFactory: () => {
      throw new Error("app auth called");
    },
  });
  expect(result.checks.find((c) => c.name === "gh")?.detail).toBe("auth status");
  expect(result.checks.some((c) => c.name.startsWith("github-app"))).toBe(false);
});

test("doctor app mode validates key permissions", async () => {
  const result = await runDoctor({
    loadConfig: async () => appConfig("/tmp/revu-engine"),
    gh: async () => ({ ok: true, detail: "gh version" }),
    runnerCheck: async () => ({ ok: true, detail: "isolated" }),
    stat: fakeStat(0o644),
  });
  expect(result.checks.find((c) => c.name === "gh")?.detail).toBe("gh version");
  expect(result.checks.find((c) => c.name === "github-app-key")?.status).toBe("fail");
});

test("doctor app mode reports sign and app lookup failures without secrets", async () => {
  const sign = await runDoctor({
    loadConfig: async () => appConfig("/tmp/e"),
    gh: async () => ({ ok: true, detail: "ok" }),
    runnerCheck: async () => ({ ok: true, detail: "ok" }),
    stat: fakeStat(),
    authFactory: () => fakeAuth({ jwt: "pem token-secret" }),
  });
  expect(sign.text).not.toContain("token-secret");
  expect(sign.checks.find((c) => c.name === "github-app-jwt")?.status).toBe("fail");
  const app = await runDoctor({
    loadConfig: async () => appConfig("/tmp/e"),
    gh: async () => ({ ok: true, detail: "ok" }),
    runnerCheck: async () => ({ ok: true, detail: "ok" }),
    stat: fakeStat(),
    authFactory: () => fakeAuth({ app: "HTTP 401" }),
  });
  expect(app.checks.find((c) => c.name === "github-app")?.status).toBe("fail");
});

test("doctor app mode continues per repo and reports token/read failures", async () => {
  const result = await runDoctor({
    loadConfig: async () => appConfig("/tmp/e"),
    gh: async () => ({ ok: true, detail: "ok" }),
    runnerCheck: async () => ({ ok: true, detail: "ok" }),
    stat: fakeStat(),
    repoNames: () => ["owner/ok", "owner/noinstall", "owner/mintfail", "owner/noread"],
    authFactory: () =>
      fakeAuth({ install: "owner/noinstall missing", token: "owner/mintfail denied", read: "noread denied" }),
  });
  expect(result.checks.find((c) => c.name === "github-installation:owner/noinstall")?.status).toBe("fail");
  expect(result.checks.some((c) => c.name.includes("owner/mintfail") && c.status === "fail")).toBe(true);
  expect(result.checks.find((c) => c.name === "github-repo-read:owner/noread")?.status).toBe("fail");
  expect(result.checks.find((c) => c.name === "github-repo-read:owner/ok")?.status).toBe("pass");
  expect(result.checks.find((c) => c.name === "github-app")?.detail).toBe(
    "name=Revu, external_url=https://revu.dev, html_url=https://github.com/apps/revu",
  );
});

test("doctor app mode discovers configured repo when installations are empty", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-doctor-"));
  try {
    const repo = join(dir, "repo");
    await repoWithOrigin(repo, "git@github.com:Owner/Repo.git");
    const calls: string[] = [];
    const result = await runDoctor({
      loadConfig: async () =>
        ConfigSchema.parse({
          repos: [{ path: repo }],
          github: { auth: "app", app_id: 1, private_key_path: "/tmp/e/app.pem", installations: {} },
        }),
      gh: async () => ({ ok: true, detail: "ok" }),
      runnerCheck: async () => ({ ok: true, detail: "ok" }),
      stat: fakeStat(),
      authFactory: () =>
        ({
          ...fakeAuth(),
          resolveInstallation: async (name: string) => {
            calls.push(`install:${name}`);
            return 1;
          },
          tokenForRepo: async (name: string) => {
            calls.push(`token:${name}`);
            return "token";
          },
          repoReadProbe: async (owner: string, name: string) => {
            calls.push(`read:${owner}/${name}`);
            return {};
          },
        }) as never,
    });
    expect(result.checks.find((c) => c.name === "github-repo-read:owner/repo")?.status).toBe("pass");
    expect(calls).toContain("install:owner/repo");
    expect(calls).toContain("read:owner/repo");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor git and gh children omit Context7 without changing host", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-doctor-env-"));
  const path = process.env.PATH;
  const previous = process.env.CONTEXT7_API_KEY;
  const sentinel = "context7-doctor-sentinel";
  try {
    const bin = join(dir, "bin");
    const repo = join(dir, "repo");
    await mkdir(bin);
    await mkdir(repo);
    for (const [name, output] of [
      ["git", "https://github.com/owner/repo.git"],
      ["gh", "gh version"],
    ] as const) {
      const file = join(bin, name);
      await writeFile(
        file,
        `#!/usr/bin/env bun\nif (process.env.CONTEXT7_API_KEY) process.exit(41);\nconsole.log(${JSON.stringify(output)});\n`,
      );
      await Bun.$`chmod +x ${file}`;
    }
    process.env.PATH = `${bin}${path ? `:${path}` : ""}`;
    process.env.CONTEXT7_API_KEY = sentinel;
    const result = await runDoctor({
      loadConfig: async () =>
        ConfigSchema.parse({
          repos: [{ path: repo }],
          github: { auth: "app", app_id: 1, private_key_path: join(dir, "app.pem"), installations: {} },
        }),
      runnerCheck: async () => ({ ok: true, detail: "isolated" }),
      stat: fakeStat(),
      authFactory: () => fakeAuth(),
      vcsFactory: () =>
        ({
          listOpenPrs: async () => [],
          listThreads: async () => ({ status: "ok", threads: [], notes: [] }),
        }) as never,
    });
    expect(result.checks.find((check) => check.name === "gh")?.status).toBe("pass");
    expect(result.checks.find((check) => check.name === "github-repo-read:owner/repo")?.status).toBe("pass");
    expect(process.env.CONTEXT7_API_KEY).toBe(sentinel);
    expect(result.text).not.toContain(sentinel);
  } finally {
    if (path === undefined) Reflect.deleteProperty(process.env, "PATH");
    else process.env.PATH = path;
    if (previous === undefined) Reflect.deleteProperty(process.env, "CONTEXT7_API_KEY");
    else process.env.CONTEXT7_API_KEY = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor app mode unions overrides and configured repos deterministically", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-doctor-"));
  try {
    const repoA = join(dir, "a");
    const repoB = join(dir, "b");
    await repoWithOrigin(repoA, "https://github.com/Owner/Zed.git");
    await repoWithOrigin(repoB, "ssh://git@github.com/owner/alpha.git");
    const seen: string[] = [];
    const result = await runDoctor({
      loadConfig: async () =>
        ConfigSchema.parse({
          repos: [{ path: repoA }, { path: repoB }],
          github: {
            auth: "app",
            app_id: 1,
            private_key_path: "/tmp/e/app.pem",
            installations: { "OWNER/ZED": 7, "owner/beta": 8 },
          },
        }),
      gh: async () => ({ ok: true, detail: "ok" }),
      runnerCheck: async () => ({ ok: true, detail: "ok" }),
      stat: fakeStat(),
      authFactory: () =>
        ({
          ...fakeAuth(),
          resolveInstallation: async (name: string) => {
            seen.push(name);
            return 1;
          },
        }) as never,
    });
    expect(seen).toEqual(["owner/alpha", "owner/beta", "owner/zed"]);
    expect(result.checks.filter((c) => c.name.startsWith("github-installation:")).map((c) => c.name)).toEqual(
      ["github-installation:owner/alpha", "github-installation:owner/beta", "github-installation:owner/zed"],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor app mode reports configured repo discovery failures", async () => {
  const result = await runDoctor({
    loadConfig: async () =>
      ConfigSchema.parse({
        repos: [{ path: "/tmp/revu-missing-repo" }],
        github: { auth: "app", app_id: 1, private_key_path: "/tmp/e/app.pem", installations: {} },
      }),
    gh: async () => ({ ok: true, detail: "ok" }),
    runnerCheck: async () => ({ ok: true, detail: "ok" }),
    stat: fakeStat(),
    authFactory: () => fakeAuth(),
  });
  const check = result.checks.find((c) => c.name === "github-repo-discovery:/tmp/revu-missing-repo");
  expect(check?.status).toBe("fail");
  expect(check?.detail).toMatch(/remote origin|ENOENT/);
  expect(result.checks.some((c) => c.name.startsWith("github-installation:"))).toBe(false);
});

test("doctor app mode full success", async () => {
  const result = await runDoctor({
    loadConfig: async () => appConfig("/tmp/e"),
    gh: async () => ({ ok: true, detail: "ok" }),
    runnerCheck: async () => ({ ok: true, detail: "ok" }),
    stat: fakeStat(),
    repoNames: () => ["owner/repo"],
    authFactory: () => fakeAuth(),
  });
  expect(result.checks.find((c) => c.name === "github-app-key")?.status).toBe("pass");
  expect(result.checks.find((c) => c.name === "github-repo-read:owner/repo")?.status).toBe("pass");
});

test("doctor probes newest unresolved revu thread without mutations", async () => {
  const run = async (
    threads: unknown | ((number: number) => unknown),
    error?: Error | ((number: number) => Error | undefined),
    status: "ok" | "partial" = "ok",
    notes: string[] = [],
  ) => {
    const calls: string[] = [];
    const result = await runDoctor({
      loadConfig: async () => appConfig("/tmp/e"),
      gh: async () => ({ ok: true, detail: "ok" }),
      runnerCheck: async () => ({ ok: true, detail: "ok" }),
      stat: fakeStat(),
      repoNames: () => ["owner/repo"],
      authFactory: () => fakeAuth(),
      vcsFactory: () => ({
        listOpenPrs: async () => {
          calls.push("listOpenPrs");
          return [
            { repo: "owner/repo", number: 3 },
            { repo: "owner/repo", number: 5 },
          ] as never;
        },
        listThreads: async (ref: { number: number }) => {
          calls.push(`listThreads:${ref.number}`);
          const lookupError = typeof error === "function" ? error(ref.number) : error;
          if (lookupError) throw lookupError;
          return {
            status,
            threads: typeof threads === "function" ? threads(ref.number) : threads,
            notes,
          } as never;
        },
      }),
    });
    return { result, calls };
  };
  const thread = (id: string, viewer_can_resolve: boolean, created_at: string) => ({
    id,
    file: "src/a.ts",
    line: 1,
    resolved: false,
    viewer_can_resolve,
    comments: [{ created_at }],
  });
  const yes = await run([thread("old", false, "2026-01-01"), thread("new", true, "2026-01-02")]);
  expect(yes.result.checks).toContainEqual({
    name: "github-thread-resolve:owner/repo",
    status: "pass",
    detail:
      "PR #5, marked=2, unresolved=2; newest thread=new, viewerCanResolve=true (API: GraphQL reviewThreads)",
  });
  expect(yes.calls).toEqual(["listOpenPrs", "listThreads:5"]);
  const older = await run((number: number) => (number === 5 ? [] : [thread("older", true, "2026-01-01")]));
  expect(older.calls).toEqual(["listOpenPrs", "listThreads:5", "listThreads:3"]);
  expect(
    older.result.checks.find((check) => check.name === "github-thread-resolve:owner/repo"),
  ).toMatchObject({
    status: "pass",
    detail:
      "PR #3, marked=1, unresolved=1; newest thread=older, viewerCanResolve=true (API: GraphQL reviewThreads)",
  });
  const partial = await run([], undefined, "partial", ["thread cap reached"]);
  expect(partial.calls).toEqual(["listOpenPrs", "listThreads:5"]);
  expect(
    partial.result.checks.find((check) => check.name === "github-thread-resolve:owner/repo"),
  ).toMatchObject({
    status: "warn",
    detail: "not tested: PR #5; thread cap reached (API: GraphQL reviewThreads)",
  });
  const partialUsable = await run([thread("partial", true, "2026-01-02")], undefined, "partial", [
    "thread cap reached",
  ]);
  expect(partialUsable.calls).toEqual(["listOpenPrs", "listThreads:5"]);
  expect(
    partialUsable.result.checks.find((check) => check.name === "github-thread-resolve:owner/repo"),
  ).toMatchObject({
    status: "pass",
    detail:
      "PR #5, marked=1, unresolved=1; newest thread=partial, viewerCanResolve=true; thread cap reached (API: GraphQL reviewThreads)",
  });
  const no = await run([thread("no", false, "2026-01-02")]);
  expect(no.result.checks.find((check) => check.name === "github-thread-resolve:owner/repo")?.status).toBe(
    "fail",
  );
  const empty = await run([]);
  expect(
    empty.result.checks.find((check) => check.name === "github-thread-resolve:owner/repo")?.detail,
  ).toContain("not tested");
  const emptyThenUnavailable = await run([], (number) =>
    number === 3 ? new Error("transport down") : undefined,
  );
  expect(emptyThenUnavailable.calls).toEqual(["listOpenPrs", "listThreads:5", "listThreads:3"]);
  expect(
    emptyThenUnavailable.result.checks.find((check) => check.name === "github-thread-resolve:owner/repo"),
  ).toMatchObject({
    status: "warn",
    detail: "not tested: no revu threads on open PRs (API: GraphQL reviewThreads)",
  });
  const unavailable = await run([], new Error("transport down"));
  expect(
    unavailable.result.checks.find((check) => check.name === "github-thread-resolve:owner/repo"),
  ).toMatchObject({
    status: "warn",
    detail: "unavailable: transport down",
  });
  expect(unavailable.calls).toEqual(["listOpenPrs", "listThreads:5", "listThreads:3"]);
  expect(
    unavailable.result.checks.find((check) => check.name === "github-thread-resolve:owner/repo")?.detail,
  ).not.toContain("no revu threads");
});

test("doctor reports both required app permissions with a known settings URL", async () => {
  const result = await runDoctor({
    loadConfig: async () => appConfig("/tmp/e"),
    gh: async () => ({ ok: true, detail: "ok" }),
    runnerCheck: async () => ({ ok: true, detail: "ok" }),
    stat: fakeStat(),
    repoNames: () => ["owner/repo"],
    authFactory: () => ({
      ...fakeAuth(),
      appIdentity: async () => ({ slug: "revu" }),
      installationPermissions: async () => ({ contents: "read", pull_requests: "read" }),
    }),
  });
  expect(
    result.checks.find((check) => check.name === "github-installation-permissions:owner/repo"),
  ).toMatchObject({
    status: "fail",
    detail:
      "missing Contents: write, Pull requests: write; update https://github.com/settings/apps/revu/permissions",
  });
});

test.each([["write"], ["read"], [undefined]])(
  "doctor diagnoses Issues %p for command reactions without changing other permission checks",
  async (issues) => {
    const result = await runDoctor({
      loadConfig: async () =>
        ConfigSchema.parse({
          review: { profile: "standard" },
          github: { auth: "app", app_id: 1, private_key_path: "/tmp/e/app.pem" },
        }),
      gh: async () => ({ ok: true, detail: "ok" }),
      runnerCheck: async () => ({ ok: true, detail: "ok" }),
      stat: fakeStat(),
      repoNames: () => ["owner/repo"],
      authFactory: () => ({
        ...fakeAuth(),
        installationPermissions: async () => ({
          contents: "write",
          pull_requests: "write",
          ...(issues ? { issues } : {}),
        }),
      }),
    });
    expect(
      result.checks.find((check) => check.name === "github-installation-permissions:owner/repo")?.status,
    ).toBe("pass");
    const check = result.checks.find((check) => check.name === "github-installation-issues:owner/repo");
    expect(check?.status).toBe(issues === "write" ? "pass" : "fail");
    expect(check?.detail).toContain("Issues: write");
    expect(check?.detail).toContain(
      issues === "write" ? "command reactions" : "required for command-reaction operations",
    );
  },
);

test("doctor warns about legacy review keys", async () => {
  const config = ConfigSchema.parse({});
  config.legacy_review_keys = ["min_severity", "max_comments"];
  const result = await runDoctor({
    loadConfig: async () => config,
    gh: async () => ({ ok: true, detail: "ok" }),
    runnerCheck: async () => ({ ok: true, detail: "ok" }),
    stat: fakeStat(),
  });
  expect(result.checks.find((check) => check.name === "legacy-review-keys")).toMatchObject({
    status: "warn",
  });
});

test("doctor checks GitNexus repositories without making provider warnings fatal", async () => {
  const deps = {
    gh: async () => ({ ok: true, detail: "ok" }),
    runnerCheck: async () => ({ ok: true, detail: "ok" }),
    stat: fakeStat(),
  };
  let constructed = 0;
  await runDoctor({
    ...deps,
    loadConfig: async () => ConfigSchema.parse({ repos: [{ path: "/git" }] }),
    contextFactory: () => {
      constructed++;
      return { check: async () => ({ ok: true, detail: "unexpected" }) };
    },
  });
  expect(constructed).toBe(0);
  const rich = await runDoctor({
    ...deps,
    loadConfig: async () =>
      ConfigSchema.parse({
        context: { provider: "gitnexus" },
        repos: [{ path: "/repo-a" }, { path: "/repo-b" }],
      }),
    contextFactory: () => ({
      check: async (path) => ({ ok: path.endsWith("repo-a"), detail: `${path} index status` }),
    }),
  });
  expect(rich.checks.find((check) => check.name === "gitnexus:/repo-a")).toMatchObject({ status: "pass" });
  expect(rich.checks.find((check) => check.name === "gitnexus:/repo-b")).toMatchObject({ status: "warn" });
  const unavailable = await runDoctor({
    ...deps,
    loadConfig: async () =>
      ConfigSchema.parse({ context: { provider: "gitnexus" }, repos: [{ path: "/repo" }] }),
    contextFactory: () => ({
      check: async () => {
        throw new Error("x".repeat(400));
      },
    }),
  });
  const check = unavailable.checks.find((value) => value.name === "gitnexus:/repo");
  if (!check) throw new Error("missing GitNexus doctor check");
  expect(check).toMatchObject({ status: "warn", detail: expect.stringContaining("unavailable") });
});

test("doctor does not classify valid repository keys", async () => {
  const state = await StateDb.open(":memory:");
  try {
    for (const [id, repo] of [
      ["owner-name", "owner/name"],
      ["owner-bad", "owner/bad-repo"],
      ["local", "local/012345abcdef"],
    ] as const)
      state.startRun({ id, repo, mode: "branch" });
    const result = await runDoctor({
      loadConfig: async () => ConfigSchema.parse({}),
      gh: async () => ({ ok: true, detail: "ok" }),
      runnerCheck: async () => ({ ok: true, detail: "ok" }),
      stat: fakeStat(),
      state,
    });
    expect(result.checks.find((check) => check.name === "fixture-runs")).toBeUndefined();
    expect(result.text).not.toContain("DELETE");
    expect(state.getRun("owner-name")?.repo).toBe("owner/name");
    expect(state.getRun("owner-bad")?.repo).toBe("owner/bad-repo");
    expect(state.getRun("local")?.repo).toBe("local/012345abcdef");
  } finally {
    state.close();
  }
});

test("doctor prunes expired chunk results from the configured state path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-doctor-cache-"));
  const original = process.env.REVU_STATE_PATH;
  try {
    const statePath = join(dir, "state.db");
    process.env.REVU_STATE_PATH = statePath;
    const state = await StateDb.open(statePath);
    const policyDigest = documentationPolicyDigest();
    state.putVerifiedChunkResult({
      chunk_key: "a".repeat(64),
      repo: "owner/repo",
      run_id: "run",
      created_at: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
      group: {
        version: CHUNK_CACHE_FORMAT_VERSION,
        sample_count: 1,
        candidates: [],
        documentation: {
          policy_digest: policyDigest,
          inventory_prompt_digest: policyDigest,
          task_ids: ["task-0"],
          zero_candidates: true,
          candidates: [],
        },
      },
      usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
    });
    state.close();
    const result = await runDoctor({
      loadConfig: async () => ConfigSchema.parse({ hindsight: { enabled: false } }),
      gh: async () => ({ ok: true, detail: "ok" }),
      runnerCheck: async () => ({ ok: true, detail: "isolated" }),
      stat: fakeStat(),
    });
    expect(result.checks.find((check) => check.name === "chunk-cache")).toMatchObject({
      status: "pass",
      detail: "pruned 1 expired result",
    });
    const reopened = await StateDb.open(statePath);
    try {
      expect(reopened.clearChunkResults()).toBe(0);
    } finally {
      reopened.close();
    }
  } finally {
    if (original === undefined) Reflect.deleteProperty(process.env, "REVU_STATE_PATH");
    else process.env.REVU_STATE_PATH = original;
    await rm(dir, { recursive: true, force: true });
  }
});

// biome-ignore format: preserves state-override continuation assertions.
test("doctor reports an invalid state override without opening fallback state", async () => {
  const original = process.env.REVU_STATE_PATH;
  let opened = 0;
  try {
    process.env.REVU_STATE_PATH = "relative.db";
    const invalid = await runDoctor({
      loadConfig: async () => ConfigSchema.parse({}),
      gh: async () => ({ ok: true, detail: "ok" }),
      runnerCheck: async () => ({ ok: true, detail: "ok" }),
      stat: fakeStat(),
      stateOpen: async () => {
        opened++;
        throw new Error("must not open");
      },
    });
    expect(opened).toBe(0);
    expect(invalid.ok).toBe(false);
    expect(invalid.checks.find((check) => check.name === "state")).toMatchObject({ status: "fail", detail: "REVU_STATE_PATH must be an absolute file path" });
    expect(invalid.checks.find((check) => check.name === "gh")?.status).toBe("pass");
    process.env.REVU_STATE_PATH = "";
    const empty = await runDoctor({
      loadConfig: async () => ConfigSchema.parse({}),
      gh: async () => ({ ok: true, detail: "ok" }),
      runnerCheck: async () => ({ ok: true, detail: "ok" }),
      stat: fakeStat(),
      stateOpen: async () => {
        opened++;
        throw new Error("must not open");
      },
    });
    expect(opened).toBe(0);
    expect(empty.checks.find((check) => check.name === "state")?.status).toBe("fail");

    process.env.REVU_STATE_PATH = "/tmp/revu-doctor-state.db";
    const valid = await runDoctor({
      loadConfig: async () => ConfigSchema.parse({}),
      gh: async () => ({ ok: true, detail: "ok" }),
      runnerCheck: async () => ({ ok: true, detail: "ok" }),
      stat: fakeStat(),
      state: { runAccounting: () => ({ since: "2026-01-01T00:00:00.000Z", count: 0, completed: 0, tokens: 0, cached_input_tokens: 0, findings: 0, byMode: { pr: { count: 0, completed: 0, tokens: 0, cached_input_tokens: 0, findings: 0 }, branch: { count: 0, completed: 0, tokens: 0, cached_input_tokens: 0, findings: 0 }, staged: { count: 0, completed: 0, tokens: 0, cached_input_tokens: 0, findings: 0 } } }), close: () => {} },
    });
    expect(valid.text).toContain("state: /tmp/revu-doctor-state.db");
  } finally {
    if (original === undefined) Reflect.deleteProperty(process.env, "REVU_STATE_PATH");
    else process.env.REVU_STATE_PATH = original;
  }
});

test("doctor model probe uses one isolated runner call and cleans three files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-doctor-probe-"));
  let call: { cwd: string; model?: string; timeoutMs?: number; maxTurns?: number } | undefined;
  let calls = 0;
  let stateOpened = false;
  let tick = 0;
  const now = () => {
    tick += 250;
    return tick;
  };
  try {
    const result = await runDoctor({
      modelProbe: "openai/test",
      probeTempDir: dir,
      now,
      loadConfig: async () => ConfigSchema.parse({}),
      runnerCheck: async () => ({ ok: true, detail: "isolated" }),
      stateOpen: async () => {
        stateOpened = true;
        throw new Error("must not open");
      },
      probeRunner: () => ({
        name: "fake",
        check: async () => ({ ok: true, detail: "unused" }),
        run: async (opts) => {
          calls++;
          call = opts;
          expect((await readdir(opts.cwd)).sort()).toEqual(["alpha.ts", "beta.ts", "gamma.ts"]);
          expect(opts.agent).toBe("reviewer");
          expect(opts.prompt.match(/## Role instructions: correctness/g)).toHaveLength(1);
          expect(opts.prompt).toContain("For every hunk, check every lens exactly once");
          expect(opts.prompt).toContain("<!-- lenses -->");
          expect(opts.prompt.match(/<!-- revu:volatile -->/g)).toHaveLength(1);
          const parity =
            opts.agent === "reviewer" &&
            opts.prompt.match(/## Role instructions: correctness/g)?.length === 1 &&
            opts.prompt.includes("For every hunk, check every lens exactly once") &&
            opts.prompt.includes("<!-- lenses -->") &&
            opts.prompt.match(/<!-- revu:volatile -->/g)?.length === 1;
          return {
            text: parity
              ? "<!-- lenses -->\ncontracts: checked, none\nlifecycle: checked, none\nerror flow: checked, none\nplaceholders/drift: checked, none\npersistence: checked, none\nconcurrency/ordering: checked, none\ninputs and boundaries: checked, none\n<!-- /lenses -->\n[]"
              : "[]",
            tokens_est: 0,
            usage: { input: 1, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 6 },
            steps: 1,
            timed_out: true,
            finalized_after_cap: true,
          };
        },
      }),
    });
    expect(call).toMatchObject({
      agent: "reviewer",
      model: "openai/test",
      timeoutMs: 100_000,
      maxTurns: 45,
    });
    expect(calls).toBe(1);
    expect(stateOpened).toBe(false);
    await expect(stat(call?.cwd ?? "")).rejects.toThrow();
    const probe = result.checks.find((check) => check.name === "model-probe");
    expect(probe).toMatchObject({ status: "pass" });
    expect(probe?.detail).toContain("model=openai/test");
    expect(probe?.detail).toContain("cap=45 turns / 100 s");
    expect(probe?.detail).toContain("wall=0.250s");
    expect(probe?.detail).toContain("tokens=input:1,cache_read:2,cache_write:3,output:4,reasoning:5,turns:6");
    expect(probe?.detail).toContain("cost=unknown");
    expect(probe?.detail).toContain("timed_out=true; finalized_after_cap=true");
    expect(probe?.detail).toContain("parsed_array=yes; findings=0");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor model probe cleans the three-file fixture after a runner failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-doctor-probe-"));
  let cwd: string | undefined;
  let stateOpened = false;
  try {
    const result = await runDoctor({
      modelProbe: "openai/test",
      probeTempDir: dir,
      loadConfig: async () => ConfigSchema.parse({}),
      runnerCheck: async () => ({ ok: true, detail: "isolated" }),
      stateOpen: async () => {
        stateOpened = true;
        throw new Error("must not open");
      },
      probeRunner: () => ({
        name: "fake",
        check: async () => ({ ok: true, detail: "unused" }),
        run: async (opts) => {
          cwd = opts.cwd;
          expect((await readdir(opts.cwd)).sort()).toEqual(["alpha.ts", "beta.ts", "gamma.ts"]);
          return {
            text: "not-json",
            tokens_est: 0,
            usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
            steps: 1,
          };
        },
      }),
    });
    expect(stateOpened).toBe(false);
    expect(result.ok).toBe(false);
    expect(result.checks.find((check) => check.name === "model-probe")?.detail).toContain("failed:");
    await expect(stat(cwd ?? "")).rejects.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor reports documentation safely and probes only when requested", async () => {
  const previous = process.env.CONTEXT7_API_KEY;
  const config = (enabled: boolean, packages: string[] = []) =>
    ConfigSchema.parse({ documentation: { enabled, packages } });
  const base = {
    gh: async () => ({ ok: true, detail: "ok" }),
    runnerCheck: async () => ({ ok: true, detail: "isolated" }),
  };
  try {
    Reflect.deleteProperty(process.env, "CONTEXT7_API_KEY");
    let factories = 0;
    const disabled = await runDoctor({
      ...base,
      loadConfig: async () => config(false),
      probeContext7: () => {
        factories++;
        throw new Error("network must not run");
      },
    });
    expect(disabled.checks.find((check) => check.name === "documentation")).toMatchObject({
      status: "warn",
      detail: "disabled",
    });
    const missing = await runDoctor({
      ...base,
      loadConfig: async () => config(true),
      probeContext7: () => {
        factories++;
        throw new Error("network must not run");
      },
    });
    expect(missing.checks.find((check) => check.name === "documentation")).toMatchObject({
      status: "warn",
      detail: "enabled; CONTEXT7_API_KEY missing",
    });
    expect(factories).toBe(0);

    process.env.CONTEXT7_API_KEY = "doctor-secret-key";
    const normal = await runDoctor({
      ...base,
      loadConfig: async () => config(true, ["react"]),
      probeContext7: () => {
        factories++;
        throw new Error("network must not run");
      },
    });
    expect(normal.checks.find((check) => check.name === "documentation")).toMatchObject({
      status: "pass",
      detail: "enabled; key present",
    });
    expect(factories).toBe(0);

    const empty = await runDoctor({
      ...base,
      loadConfig: async () => config(true),
      probeContext7: () => {
        factories++;
        throw new Error("network must not run");
      },
    });
    expect(empty.checks.find((check) => check.name === "documentation")).toMatchObject({
      status: "warn",
      detail: "enabled; key present; packages empty",
    });
    expect(factories).toBe(0);

    for (const [status, attempted, expected] of [
      ["ok", 2, "pass"],
      ["rate_limited", 1, "warn"],
      ["unauthenticated", 1, "warn"],
    ] as const) {
      const result = await runDoctor({
        ...base,
        documentationProbe: true,
        loadConfig: async () => config(true),
        probeContext7: async () =>
          status === "ok"
            ? {
                status: "ok" as const,
                library_id: "/facebook/react",
                version: "19.0.0",
                evidence: [
                  {
                    evidence_id: "evidence",
                    source_id: "source:hash",
                    excerpt: "x",
                    content_sha256: "hash",
                    retrieved_at: "2026-01-01T00:00:00.000Z",
                    library_id: "/facebook/react",
                    version: "19.0.0",
                  },
                ] as const,
                links: [],
                omitted: 0,
                unusable: 0,
                requests: { attempted, deduped: 0 },
              }
            : { status, requests: { attempted, deduped: 0 } },
      });
      expect(result.checks.find((check) => check.name === "documentation-probe")).toMatchObject({
        status: expected,
        detail: `status=${status}; requests=${attempted}`,
      });
      expect(result.text).not.toContain("doctor-secret-key");
    }
  } finally {
    if (previous === undefined) Reflect.deleteProperty(process.env, "CONTEXT7_API_KEY");
    else process.env.CONTEXT7_API_KEY = previous;
  }
});

test("doctor reports current calibration rows without contacting a backend", async () => {
  const configDir = defaultConfigDir();
  const calibrationPath = join(configDir, "decisions/calibration.json");
  let backendCalls = 0;
  const fetch = globalThis.fetch;
  const doctor = () =>
    runDoctor({
      loadConfig: async () => ConfigSchema.parse({ decisions: { backend: "laya-http" } }),
      gh: async () => ({ ok: true, detail: "ok" }),
      runnerCheck: async () => ({ ok: true, detail: "isolated" }),
    });
  try {
    globalThis.fetch = (async () => {
      backendCalls++;
      throw new Error("doctor must not contact the decision backend");
    }) as unknown as typeof fetch;
    await mkdir(join(configDir, "decisions"), { recursive: true });
    await rm(calibrationPath, { force: true });
    const missing = (await doctor()).checks.find((check) => check.name === "decision-calibration");
    expect(missing).toMatchObject({ status: "warn" });
    expect(missing?.detail).toContain(`${calibrationPath}; valid=0`);

    await writeFile(
      calibrationPath,
      JSON.stringify([
        {
          model: "convaiinnovations/laya/typed-decisions",
          question: "gate",
          options: ["full", "light", "skip"],
          instructions_version: "2",
          temperature: 1,
        },
        {
          model: "convaiinnovations/laya/typed-decisions",
          question: "gate",
          options: ["full", "light", "skip"],
          instructions_version: "1",
          temperature: 1,
        },
        {
          model: "laya-http",
          question: "reply",
          options: ["rejected", "question", "open", "instruction", "fixed", "accepted"],
          instructions_version: "2",
          temperature: 1,
        },
        {
          model: "laya-http",
          question: "gate",
          options: ["full", "light"],
          instructions_version: "2",
          temperature: 1,
        },
      ]),
    );
    const valid = (await doctor()).checks.find((check) => check.name === "decision-calibration");
    expect(valid).toMatchObject({
      status: "pass",
      detail: `${calibrationPath}; valid=4; current=2; models=convaiinnovations/laya/typed-decisions:1,laya-http:1`,
    });
    expect(backendCalls).toBe(0);

    await writeFile(calibrationPath, "{");
    const malformed = (await doctor()).checks.find((check) => check.name === "decision-calibration");
    expect(malformed).toMatchObject({ status: "warn" });
    expect(malformed?.detail).toContain(`${calibrationPath}; valid=0`);
  } finally {
    globalThis.fetch = fetch;
    await rm(calibrationPath, { force: true });
  }
});

test("doctor reads decision calibration beside an explicit config path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-doctor-calibration-"));
  const configDir = join(dir, "config");
  const configPath = join(configDir, "config.toml");
  const calibrationPath = join(configDir, "decisions/calibration.json");
  try {
    await mkdir(join(configDir, "decisions"), { recursive: true });
    await writeFile(
      calibrationPath,
      JSON.stringify(
        ["zeta", "alpha", "eta", "beta", "delta", "gamma", "epsilon", "theta", "iota"].map((model) => ({
          model,
          question: "gate",
          options: ["full", "light", "skip"],
          instructions_version: "2",
          temperature: 1,
        })),
      ),
    );
    const result = await runDoctor({
      configPath,
      loadConfig: async () => ConfigSchema.parse({ decisions: { backend: "laya-http" } }),
      gh: async () => ({ ok: true, detail: "ok" }),
      runnerCheck: async () => ({ ok: true, detail: "isolated" }),
    });
    expect(result.checks.find((check) => check.name === "decision-calibration")).toMatchObject({
      status: "pass",
      detail: `${calibrationPath}; valid=9; current=9; models=alpha:1,beta:1,delta:1,epsilon:1,eta:1,gamma:1,iota:1,theta:1,…`,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor defaults to Direct check and fails closed without endpoint configuration", async () => {
  const result = await runDoctor({
    loadConfig: async () => ConfigSchema.parse({}),
    gh: async () => ({ ok: true, detail: "ok" }),
    state: {
      runAccounting: () => {
        throw new Error("no fixture accounting");
      },
      close: () => {},
    },
  });
  expect(result.checks.find((check) => check.name === "runner")).toMatchObject({
    status: "fail",
    detail: expect.stringContaining("engine.direct.endpoints"),
  });
  for (const name of [
    "engine-dir",
    "engine-signature",
    "cache-affinity",
    "opencode-global-config",
    "mcp",
    "opencode",
  ])
    expect(result.checks.some((check) => check.name === name)).toBe(false);
});

test("ordinary model probe cannot bypass subscription owner guards", async () => {
  let dispatches = 0;
  const result = await runDoctor({
    loadConfig: async () =>
      ConfigSchema.parse({
        engine: {
          direct: {
            endpoints: {
              sub: { transport: "openai-codex", auth_file: "~/.config/revu/auth-owner/probe.json" },
            },
            models: { "openai/**": "sub" },
          },
        },
      }),
    modelProbe: "openai/gpt-5.4",
    runnerCheck: async () => ({ ok: true, detail: "offline" }),
    codexSdkInspect: async () => ({ version: "0.73.1", oauth: true, providers: ["openai-codex"] }),
    probeRunner: () => {
      dispatches++;
      throw new Error("PROBE_CANARY");
    },
  });
  expect(dispatches).toBe(0);
  expect(result.checks.find((check) => check.name === "model-probe")?.detail).toContain("not dispatched");
});

test("Codex doctor reports shipped transport policy without backend acceptance", async () => {
  const result = await runDoctor({
    loadConfig: async () => ConfigSchema.parse({}),
    gh: async () => ({ ok: true, detail: "ok" }),
    runnerCheck: async () => ({ ok: true, detail: "ok" }),
    codexSdkInspect: async () => ({ version: "0.73.1", oauth: true, providers: ["openai-codex"] }),
  });
  expect(result.text).toContain("subscription transport shipped");
  expect(result.text).toContain("backend acceptance unverified");
  expect(result.text).not.toContain("Phase 3 subscription transport not shipped");
});

test("doctor reports Direct fixer safety only for enabled repositories", async () => {
  const config = ConfigSchema.parse({
    engine: {
      direct: {
        endpoints: { local: { transport: "openai-compatible", base_url: "http://127.0.0.1:4444" } },
        models: { "openai/**": "local" },
      },
    },
    repos: [{ path: "/repo", fix_agent: true }],
  });
  const result = await runDoctor({
    loadConfig: async () => config,
    gh: async () => ({ ok: true, detail: "ok" }),
    state: {
      runAccounting: () => {
        throw new Error("no fixture accounting");
      },
      close: () => {},
    },
  });
  expect(result.checks.find((check) => check.name === "fix-agent")).toMatchObject({
    status: "pass",
    detail: expect.stringContaining("host-scoped edit_file only"),
  });
});
