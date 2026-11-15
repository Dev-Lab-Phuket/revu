import { beforeAll, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmod, lstat, mkdtemp, readFile, readdir, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import type { Worker } from "node:worker_threads";
import type { AssistantMessage, AssistantMessageEvent, Context, Model } from "@mariozechner/pi-ai";
import type { OpenAICodexResponsesOptions } from "@mariozechner/pi-ai/openai-codex-responses";
import {
  PINNED_PI_AI_VERSION,
  type ProbeSdk,
  atomicAuth,
  authPath,
  isolatedOAuth,
  main,
  readAuth,
  redactEvidence,
  runCheck,
  summarizePayload,
} from "../scripts/check-openai-codex.ts";
import { loadAgentRegistry } from "../src/runner/registry.ts";
import { testSandbox } from "./preload.ts";

let installedPiAiVersion: string;
// Validate the required dev dependency before fixtures; missing or mismatched metadata must fail.
beforeAll(async () => {
  let installed: { name?: unknown; version?: unknown };
  try {
    const entry = await realpath(
      Bun.resolveSync("@mariozechner/pi-ai", resolve(import.meta.dir, "../scripts")),
    );
    installed = JSON.parse(await readFile(join(dirname(entry), "..", "package.json"), "utf8"));
  } catch (cause) {
    throw new Error("Required dev dependency @mariozechner/pi-ai metadata unavailable; run bun install.", {
      cause,
    });
  }
  expect(installed.name).toBe("@mariozechner/pi-ai");
  expect(typeof installed.version).toBe("string");
  expect(installed.version).toBe(PINNED_PI_AI_VERSION);
  installedPiAiVersion = installed.version as string;
});
function expectRuntime(runtime: unknown, sdkSource: string) {
  expect(runtime).toMatchObject({
    piAiExpected: PINNED_PI_AI_VERSION,
    piAiObserved: installedPiAiVersion,
    piAiMatchesPin: installedPiAiVersion === PINNED_PI_AI_VERSION,
    bun: Bun.version,
    sdkSource,
    versionSource:
      "installed package metadata resolved from the script; describes the SDK used only when sdkSource is installed",
  });
}

test("help and empty invocation report runtime without SDK loading", async () => {
  let loads = 0;
  for (const args of [[], ["--help"]]) {
    const output: string[] = [];
    const deps = {
      home: testSandbox.sandbox,
      loadSdk: async () => {
        loads++;
        return stub().sdk;
      },
      output: (text: string) => output.push(text),
    };
    expect(await main(args, deps)).toBe(0);
    expect(output).toHaveLength(1);
    const report = JSON.parse(output[0] ?? "{}");
    expectRuntime(report.runtime, "not-loaded");
    expect(report.help).toContain("--phase");
    expect(report.help).toContain("--baseline-status");
    expect(loads).toBe(0);
  }
});

test("rejected CLI arguments include runtime metadata without loading the SDK", async () => {
  const path = authPath(testSandbox.sandbox);
  let loads = 0;
  for (const args of [
    ["--owner-observation", "--owner-confirm", "--clients-status", "signed-out"],
    [
      "--owner-observation",
      "--owner-confirm",
      "--phase",
      "post-login",
      "--clients-status",
      "unchanged",
      "--baseline-status",
      "unchanged",
    ],
    [
      "--owner-observation",
      "--owner-confirm",
      "--phase",
      "post-refresh",
      "--clients-status",
      "unchanged",
      "--baseline-status",
      "invalid",
    ],
    ["--offline", "--owner-confirm"],
    ["--offline", "--offline"],
    ["--offline", "--unknown"],
    ["--login", "--owner-confirm", "--auth-file"],
    ["--refresh-once", "--auth-file", path],
    ["--live", "--owner-confirm", "--auth-file", path],
    ["--live", "--help"],
  ]) {
    const output: string[] = [];
    expect(
      await main(args, {
        home: testSandbox.sandbox,
        loadSdk: async () => {
          loads++;
          return stub().sdk;
        },
        output: (text) => output.push(text),
      }),
    ).toBe(2);
    expect(output).toHaveLength(1);
    const report = JSON.parse(output[0] ?? "{}");
    expectRuntime(report.runtime, "not-loaded");
    expect(report.diagnostic).toBe("Invalid integration-check arguments.");
    expect(report.help).toContain("--phase");
    expect(loads).toBe(0);
  }
});

test("failed CLI modes retain safe runtime metadata without real SDK/auth", async () => {
  const path = authPath(testSandbox.sandbox);
  for (const args of [
    ["--offline"],
    ["--login", "--owner-confirm", "--auth-file", path],
    ["--live", "--owner-confirm", "--auth-file", path, "--model", "stub"],
  ]) {
    for (const rejectLoad of [true, false]) {
      const fake = stub();
      fake.sdk.getModels = () => {
        throw new Error("secret SDK error");
      };
      fake.sdk.login = async () => {
        throw new Error("secret OAuth error");
      };
      const output: string[] = [];
      expect(
        await main(args, {
          home: testSandbox.sandbox,
          loadSdk: async () => {
            if (rejectLoad) throw new Error("secret loader error");
            return fake.sdk;
          },
          output: (text) => output.push(text),
        }),
      ).toBe(2);
      const report = JSON.parse(output[0] ?? "{}");
      expectRuntime(report.runtime, rejectLoad ? "not-loaded" : "injected");
      expect(report.diagnostic).toBe(
        "Integration probe incomplete; SDK/auth details omitted for credential safety.",
      );
      expect(output.join(" ")).not.toContain("secret");
    }
  }
});
function workerStub() {
  const worker = new EventEmitter();
  let terminated = false;
  Object.assign(worker, {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    terminate: async () => {
      terminated = true;
      return 0;
    },
    postMessage: () => {
      worker.emit("message", { code: 0 });
    },
  });
  return { worker, createWorker: () => worker as unknown as Worker, terminated: () => terminated };
}

test("OAuth isolation times out a hanging worker and cleans listeners without SDK/network", async () => {
  const fake = workerStub();
  const counts = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
  const output: string[] = [];
  expect(
    await isolatedOAuth(["--login"], (text) => output.push(text), {
      createWorker: fake.createWorker,
      timeoutMs: 5,
    }),
  ).toBe(2);
  const report = JSON.parse(output[0] ?? "{}");
  expect(report.diagnostic).toBe("login timed out");
  expectRuntime(report.runtime, "not-loaded");
  expect(fake.terminated()).toBe(true);
  expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(counts);
});

for (const home of [undefined, testSandbox.sandbox]) {
  test(`OAuth worker data preserves ${home === undefined ? "default" : "injected"} home`, async () => {
    const fake = workerStub();
    const args = ["--help"];
    let forwarded: unknown;
    const pending = isolatedOAuth(args, () => undefined, {
      ...(home !== undefined ? { home } : {}),
      createWorker: (data) => {
        forwarded = data;
        return fake.createWorker();
      },
      timeoutMs: 100,
    });
    fake.worker.emit("message", { code: 0 });
    expect(await pending).toBe(0);
    expect(forwarded).toEqual({
      kind: "revu-g1-oauth",
      args,
      ...(home !== undefined ? { home } : {}),
    });
    expect(Object.hasOwn(forwarded as object, "home")).toBe(home !== undefined);
    expect(fake.terminated()).toBe(true);
  });
}

for (const mode of ["--login", "--refresh-once"]) {
  test(`${mode} timeout records injected loading only after worker acknowledgment`, async () => {
    const fake = workerStub();
    const output: string[] = [];
    const pending = isolatedOAuth([mode], (text) => output.push(text), {
      createWorker: fake.createWorker,
      timeoutMs: 5,
    });
    fake.worker.emit("message", { kind: "sdk-loaded" });
    expect(await pending).toBe(2);
    const report = JSON.parse(output[0] ?? "{}");
    expectRuntime(report.runtime, "injected");
    expect(report.diagnostic).toBe(mode === "--login" ? "login timed out" : "refresh timed out");
    expect(report.rows).toBeUndefined();
    expect(fake.terminated()).toBe(true);
  });
}

test("OAuth interruption cannot terminate parent credential persistence", async () => {
  const fake = workerStub();
  const path = authPath(testSandbox.sandbox);
  expect(path.startsWith(testSandbox.sandbox + sep)).toBe(true);
  let settle: () => void = () => undefined;
  let entered: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const pending = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const output: string[] = [];
  const result = isolatedOAuth(["--refresh-once", "--auth-file", path], (text) => output.push(text), {
    createWorker: fake.createWorker,
    timeoutMs: 20,
    home: testSandbox.sandbox,
    persistAuth: async (ownedPath, auth) => {
      entered();
      await pending;
      await atomicAuth(ownedPath, auth, testSandbox.sandbox);
    },
  });
  fake.worker.emit("message", { kind: "persist", credentials });
  await started;
  process.emit("SIGINT");
  process.emit("SIGINT");
  const signalListeners = process.listenerCount("SIGINT");
  expect(fake.terminated()).toBe(false);
  settle();
  try {
    expect(await result).toBe(130);
    expect(signalListeners).toBeGreaterThan(0);
    expect((await readAuth(path, testSandbox.sandbox)).refresh).toBe(credentials.refresh);
    expect(fake.terminated()).toBe(true);
    expect(
      (await readdir(join(testSandbox.sandbox, ".config", "revu", "auth"))).some((name) =>
        name.startsWith(".probe-"),
      ),
    ).toBe(false);
    expect(output.join(" ")).not.toContain(credentials.access);
  } finally {
    await rm(path, { force: true });
  }
});

test("OAuth worker output has a cumulative 64 KiB bound", async () => {
  const fake = workerStub();
  const output: string[] = [];
  const result = isolatedOAuth(["--login"], (text) => output.push(text), {
    createWorker: fake.createWorker,
    timeoutMs: 50,
  });
  fake.worker.emit("message", { output: "x".repeat(40_000) });
  fake.worker.emit("message", { output: "y".repeat(40_000) });
  expect(await result).toBe(2);
  expect(output).toHaveLength(1);
  expect(fake.terminated()).toBe(true);
});
const model = {
  id: "stub",
  api: "openai-codex-responses",
  provider: "openai-codex",
  baseUrl: "https://chatgpt.com/backend-api",
} as Model<"openai-codex-responses">;
const credentials = { access: "fixture-access", refresh: "fixture-refresh", expires: Date.now() + 600_000 };
function message(call = false): AssistantMessage {
  return {
    role: "assistant",
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: 0,
    content: call
      ? [
          { type: "thinking", thinking: "opaque", thinkingSignature: "retained" },
          {
            type: "toolCall",
            id: "call|item",
            name: "read_file",
            arguments: { path: "fixture.ts", start_line: 1, end_line: 1 },
          },
        ]
      : [{ type: "text", text: "[]" }],
    stopReason: call ? "toolUse" : "stop",
    usage: {
      input: 12,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 14,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}
async function applySdkPayloadHook(
  opts: OpenAICodexResponsesOptions,
  body: Record<string, unknown>,
  hookModel: Model<"openai-codex-responses">,
) {
  const next = await opts.onPayload?.(body, hookModel);
  return JSON.parse(JSON.stringify(next !== undefined ? next : body)) as Record<string, unknown>;
}

test("SDK payload hook serializes in-place mutations and replacements", async () => {
  const body = { instructions: "original", tools: undefined };
  const mutated = await applySdkPayloadHook(
    {
      onPayload: (payload) => {
        Object.assign(payload as object, { instructions: "mutated" });
      },
    },
    body,
    model,
  );
  expect(mutated).toEqual({ instructions: "mutated" });
  const replacement = await applySdkPayloadHook(
    { onPayload: () => ({ instructions: "replacement", tools: undefined }) },
    body,
    model,
  );
  expect(replacement).toEqual({ instructions: "replacement" });
  expect(body.instructions).toBe("mutated");
});
function stub(replies: AssistantMessage[] = [message(true), message(), message()]): {
  sdk: ProbeSdk;
  contexts: Context[];
  options: Record<string, unknown>[];
  payloads: Record<string, unknown>[];
  models: Model<"openai-codex-responses">[];
} {
  const contexts: Context[] = [];
  const options: Record<string, unknown>[] = [];
  const payloads: Record<string, unknown>[] = [];
  const models: Model<"openai-codex-responses">[] = [];
  const sdk: ProbeSdk = {
    getModels: () => [model],
    stream: (streamModel, context, opts) => {
      models.push(structuredClone(streamModel));
      contexts.push(structuredClone(context));
      options.push({ ...opts });
      const reply = replies.shift() ?? message();
      return (async function* () {
        try {
          const payload = {
            instructions: context.systemPrompt || "You are a helpful assistant.",
            tools: context.tools?.length
              ? context.tools.map((tool) => ({
                  type: "function",
                  name: tool.name,
                  parameters: tool.parameters,
                }))
              : undefined,
            prompt_cache_key: opts.sessionId,
            tool_choice: "auto",
            reasoning: { effort: "low" },
          };
          payloads.push(await applySdkPayloadHook(opts, payload, streamModel));
          await opts.onResponse?.(
            {
              status: 200,
              headers: {
                authorization: "Bearer bad",
                "retry-after": "2",
                "X-Codex-Used-Fixture-Refresh": "1",
              },
            },
            streamModel,
          );
          yield { type: "done", reason: reply.stopReason === "toolUse" ? "toolUse" : "stop", message: reply };
        } catch {
          const reason = opts.signal?.aborted ? "aborted" : "error";
          yield {
            type: "error",
            reason,
            error: { ...message(), stopReason: reason, errorMessage: "stub hook failure" },
          };
          return;
        }
      })();
    },
  };
  return { sdk, contexts, options, payloads, models };
}

describe("manual Codex integration checker (network-free SDK)", () => {
  test("owner CLI gating, redacted output, STOP and listener cleanup", async () => {
    const fake = stub();
    let loads = 0;
    const output: string[] = [];
    const deps = {
      home: testSandbox.sandbox,
      loadSdk: async () => {
        loads++;
        return fake.sdk;
      },
      output: (text: string) => output.push(text),
    };
    const path = authPath(testSandbox.sandbox);
    expect(path.startsWith(testSandbox.sandbox + sep)).toBe(true);
    const flags = ["--live", "--auth-file", path, "--model", "stub"];
    expect(await main(flags, deps)).toBe(2);
    expect(loads).toBe(0);
    expect(fake.contexts).toHaveLength(0);
    await atomicAuth(path, credentials, testSandbox.sandbox);
    const count = process.listenerCount("SIGINT");
    try {
      expect(await main([...flags, "--owner-confirm"], deps)).toBe(0);
      const report = JSON.parse(output.at(-1) ?? "{}");
      expect(report.version).toBeUndefined();
      expectRuntime(report.runtime, "injected");
      expect(report.rows).toHaveLength(9);
      // Keep request evidence unchanged; sdkSource labels the injected transport.
      expect(report.rows[0].status).toBe("observed");
      expect(report.rows[0].method).toBe("live");
      expect(report.rows[0].answer).toBe(
        "Request completed; login/refresh and compiled loading unverified in this mode.",
      );
      expect(report.rows[7].status).not.toBe("observed");
      expect(report.rows[7].answer).toEndWith("stays unknown.");
      expect(report.rows[4].evidence[0].totalTokens).toBe(14);
      expect(report.rows[5].evidence.prefixEstimatedTokens).toBe(2500);
      expect(report.rows[5].evidence.prefixBytes).toBe(31389);
      for (const secret of [credentials.access, credentials.refresh])
        expect(output.join(" ")).not.toContain(secret);
      expect(output.at(-1)).not.toContain("fixture-refresh");
      expect(output.at(-1)).not.toContain("x-codex-used-fixture-refresh");
      expect(await main([...flags, "--owner-confirm", "--sample2", "--turn2"], deps)).toBe(2);
      expect(await main([...flags, "--owner-confirm", "--custom-model", "owner-id"], deps)).toBe(2);
      expect(fake.contexts).toHaveLength(2);
      for (const mode of ["--sample2", "--turn2"]) {
        const experiment = stub(mode === "--sample2" ? [message(), message()] : undefined);
        const experimentDeps = { ...deps, loadSdk: async () => experiment.sdk };
        expect(await main([...flags, "--owner-confirm", mode], experimentDeps)).toBe(0);
        expect(experiment.contexts).toHaveLength(2);
        if (mode === "--sample2") {
          expect(experiment.contexts[1]).toEqual(experiment.contexts[0]);
          expect(experiment.contexts[0]?.tools).toBeUndefined();
        } else {
          expect(experiment.contexts[1]?.tools).toEqual(experiment.contexts[0]?.tools);
          expect(experiment.contexts[0]?.tools?.map((tool) => tool.name)).toEqual(["read_file"]);
        }
      }
      const unexpected = message(true);
      const call = unexpected.content[1];
      if (call?.type === "toolCall") call.name = "shell";
      fake.sdk.stream = stub([unexpected]).sdk.stream;
      expect(await main([...flags, "--owner-confirm"], deps)).toBe(3);
      expect(process.listenerCount("SIGINT")).toBe(count);
    } finally {
      await rm(path, { force: true });
    }
  });

  test("owner-only OAuth login and exactly one expired refresh, never implicit", async () => {
    const fake = stub();
    let logins = 0;
    let refreshes = 0;
    fake.sdk.login = async () => {
      logins++;
      return credentials;
    };
    fake.sdk.refresh = async (auth) => {
      refreshes++;
      expect(auth.expires).toBeLessThanOrEqual(Date.now());
      return credentials;
    };
    const output: string[] = [];
    const deps = {
      home: testSandbox.sandbox,
      loadSdk: async () => fake.sdk,
      output: (text: string) => output.push(text),
    };
    const path = authPath(testSandbox.sandbox);
    expect(path.startsWith(testSandbox.sandbox + sep)).toBe(true);
    const flags = ["--auth-file", path];
    expect(await main(["--login", ...flags], deps)).toBe(2);
    expect(logins).toBe(0);
    try {
      expect(await main(["--login", "--owner-confirm", ...flags], deps)).toBe(0);
      expect(logins).toBe(1);
      const login = JSON.parse(output.at(-1) ?? "{}");
      expect(login.ownerChecklist).toContain("--phase post-login");
      expect(login.ownerChecklist).not.toContain("--phase post-refresh");
      expect(login.ownerChecklist).toContain("never open, copy or modify");
      expect(login.ownerChecklist).toContain("their credential files");
      expect(login.rows[0].status).toBe("unknown");
      expect(login.rows[0].evidence.oauth).toEqual({
        operation: "loginOpenAICodex",
        context: "main-thread",
        sdkSource: "injected",
        exercised: false,
      });
      expectRuntime(login.runtime, "injected");
      expect((await lstat(path)).mode & 0o777).toBe(0o600);
      expect(await main(["--refresh-once", "--owner-confirm", ...flags], deps)).toBe(2);
      expect(refreshes).toBe(0);
      await atomicAuth(path, { ...credentials, expires: 0 }, testSandbox.sandbox);
      expect(await main(["--refresh-once", "--owner-confirm", ...flags], deps)).toBe(0);
      expect(refreshes).toBe(1);
      expect(output.join(" ")).not.toContain(credentials.access);
      expect(output.join(" ")).not.toContain(credentials.refresh);
      const refresh = JSON.parse(output.at(-1) ?? "{}");
      expect(refresh.ownerChecklist).toContain("--phase post-refresh");
      expect(refresh.ownerChecklist).toContain("--baseline-status");
      expect(refresh.ownerChecklist).toContain("never open, copy or modify");
      expect(refresh.ownerChecklist).toContain("no credential files");
      expect(refresh.ownerChecklist).not.toEqual(login.ownerChecklist);
      expect(refresh.rows[0].status).toBe("unknown");
      expect(refresh.rows[0].evidence.oauth).toEqual({
        operation: "getOAuthApiKey",
        context: "main-thread",
        sdkSource: "injected",
        exercised: false,
      });
      expectRuntime(refresh.runtime, "injected");
    } finally {
      await rm(path, { force: true });
    }
  });

  test("owner observations separate login baseline from refresh without loading SDK", async () => {
    let loads = 0;
    const output: string[] = [];
    const deps = {
      home: testSandbox.sandbox,
      loadSdk: async () => {
        loads++;
        return stub().sdk;
      },
      output: (text: string) => output.push(text),
    };
    const flags = ["--owner-observation", "--owner-confirm", "--clients-status", "signed-out"];
    for (const extra of [
      [],
      ["--phase", "invalid"],
      ["--phase", "post-login", "--baseline-status", "unchanged"],
      ["--phase", "post-refresh", "--baseline-status", "invalid"],
      ["--phase", "post-refresh", "--auth-file", "forbidden"],
      ["--phase", "invalid", "--help"],
      ["--phase", "post-refresh", "--auth-file", "forbidden", "--help"],
    ]) {
      expect(await main([...flags, ...extra], deps)).toBe(2);
    }
    for (const extra of [[], ["--clients-status", "invalid"]]) {
      expect(
        await main(["--owner-observation", "--owner-confirm", "--phase", "post-login", ...extra], deps),
      ).toBe(2);
    }
    expect(loads).toBe(0);
    expect(await main([...flags, "--phase", "post-login"], deps)).toBe(0);
    const login = JSON.parse(output.at(-1) ?? "{}");
    expect(login.rows[8].status).toBe("unknown");
    expect(login.rows[8].evidence).toMatchObject({
      event: "login",
      loginAttribution: "sign-out-followed-login",
      refreshAttribution: "unknown",
      baselineOnly: true,
    });
    expect(login.rows[8].answer).not.toContain("after revu refresh");
    expectRuntime(login.runtime, "not-loaded");
    for (const baseline of [undefined, "signed-out", "unknown", "unchanged"]) {
      expect(
        await main(
          [...flags, "--phase", "post-refresh", ...(baseline ? ["--baseline-status", baseline] : [])],
          deps,
        ),
      ).toBe(0);
      const report = JSON.parse(output.at(-1) ?? "{}");
      expect(report.rows[8].status).toBe(baseline === "unchanged" ? "observed" : "unknown");
      expect(report.rows[8].evidence.refreshAttribution).toBe(
        baseline === "unchanged" ? "sign-out-followed-refresh" : "unknown",
      );
      expect(report.rows[8].evidence.causalityVerified).toBe(false);
      expectRuntime(report.runtime, "not-loaded");
    }
    for (const observation of ["unchanged", "unknown"]) {
      expect(
        await main(
          [
            "--owner-observation",
            "--owner-confirm",
            "--phase",
            "post-refresh",
            "--clients-status",
            observation,
            "--baseline-status",
            "unchanged",
          ],
          deps,
        ),
      ).toBe(0);
      const report = JSON.parse(output.at(-1) ?? "{}");
      expect(report.rows[8].status).toBe(observation === "unchanged" ? "observed" : "unknown");
      expect(report.rows[8].evidence.refreshAttribution).toBe(
        observation === "unchanged" ? "no-sign-out-after-refresh" : "unknown",
      );
    }
    expect(loads).toBe(0);
  });
  test("custom descriptor keeps trusted registry endpoint and records outcome", async () => {
    const fake = stub();
    const template = structuredClone(model);
    const result = await runCheck(fake.sdk, { model: "owner-id", credentials, customModel: true });
    expect(result.piAiExpected).toBe(PINNED_PI_AI_VERSION);
    expect(fake.models.length).toBe(fake.contexts.length);
    expect(fake.models.length).toBeGreaterThanOrEqual(1);
    for (const streamed of fake.models) {
      expect(streamed).toEqual({ ...model, id: "owner-id" });
      expect(streamed.provider).toBe("openai-codex");
      expect(streamed.api).toBe("openai-codex-responses");
      expect(streamed.baseUrl).toBe("https://chatgpt.com/backend-api");
    }
    expect(model.id).toBe("stub");
    expect(model).toEqual(template);
    const unknown = stub();
    await expect(runCheck(unknown.sdk, { model: "owner-id", credentials })).rejects.toThrow(
      "explicit supported model or custom descriptor required",
    );
    expect(unknown.models).toHaveLength(0);
    expect(unknown.contexts).toHaveLength(0);
    expect(result.rows[6]?.answer).toContain("custom");
    expect(result.rows[6]?.answer).toContain("completed");
  });

  test("explicit turn2 keeps tool/instruction prefix stable within retry reserve", async () => {
    const fake = stub();
    const result = await runCheck(fake.sdk, { model: "stub", credentials, mode: "turn2" });
    expect(fake.contexts[1]?.tools).toEqual(fake.contexts[0]?.tools);
    expect(fake.contexts[1]?.systemPrompt).toBe(fake.contexts[0]?.systemPrompt);
    expect(result.rows[5]?.status).toBe("observed");
    expect(result.reservedRequests).toBe(8);
  });
  test("import/help/offline never invoke auth or streaming", async () => {
    const fake = stub();
    const output: string[] = [];
    const deps = { loadSdk: async () => fake.sdk, output: (text: string) => output.push(text) };
    expect(await main(["--help"], deps)).toBe(0);
    expect(await main(["--offline"], deps)).toBe(0);
    const report = JSON.parse(output.at(-1) ?? "{}");
    expect(report.version).toBeUndefined();
    expectRuntime(report.runtime, "injected");
    expect(fake.contexts).toHaveLength(0);
    expect(output.join(" ")).not.toContain(credentials.access);
    expect(await main(["--live"], deps)).toBe(2);
    expect(fake.contexts).toHaveLength(0);
  });

  test("actual registry/read_file executor, optional schema, SDK IDs/reasoning and tool-free history", async () => {
    const fake = stub();
    const result = await runCheck(fake.sdk, { model: "stub", credentials, attemptsPerCall: 1 });
    expect(result.rows.map((row) => row.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(result.stop).toBe(false);
    expect(result.toolEvidence[0]?.name).toBe("read");
    expect(result.toolEvidence[0]?.status).toBe("completed");
    const first = fake.contexts[0];
    expect(first?.systemPrompt).toContain("review");
    expect(first?.tools?.map((tool) => tool.name)).toEqual(["read_file"]);
    const parameters = first?.tools?.[0]?.parameters;
    expect(parameters).toBeDefined();
    if (!parameters) throw new Error("missing tool parameters");
    expect((parameters as unknown as { required: string[] }).required).toEqual(["path"]);
    const next = fake.contexts[1];
    expect(next?.tools).toEqual(first?.tools);
    expect(fake.contexts[2]?.tools).toBeUndefined();
    expect(fake.payloads[2]?.tool_choice).toBe("auto");
    expect(fake.payloads[2]?.tools).toBeUndefined();
    expect(next?.messages[1]).toEqual(message(true));
    expect(next?.messages[2]).toMatchObject({
      role: "toolResult",
      toolCallId: "call|item",
      toolName: "read_file",
    });
    expect(JSON.stringify(next?.messages[2])).toContain("export const answer");
    expect(fake.options[0]?.apiKey).toBe(credentials.access);
    expect(fake.options[0]?.maxRetries).toBe(0);
    expect(result.requests).toBe(4);
    expect(result.rows[0]?.status).toBe("observed");
    expect(result.rows[2]?.status).toBe("unknown");
    expect(result.rows[2]?.answer).toContain("backend-added hosted tools unknown");
    expect(result.rows[3]?.status).toBe("observed");
    expect(result.rows[5]?.status).toBe("observed");
    expect(result.rows[5]?.answer).toContain("0");
    expect(result.rows[8]?.status).toBe("unknown");
  });

  for (const event of [
    { type: "response.output_item.added", item: { type: "web_search_call", id: "secret-id" } },
    { type: "response.output_item.done", item: { type: "code_interpreter_call" } },
    { type: "response.completed", response: { tools: [{ type: "web_search" }] } },
    { type: "response.completed", response: { output: [{ type: "mcp_call" }] } },
    { type: "response.web_search_call.in_progress" },
  ]) {
    test(`raw backend ${event.type} detects tools discarded by SDK`, async () => {
      const original = globalThis.fetch;
      const wire = `data: ${JSON.stringify(event)}\n\n`;
      const fakeFetch = (async () => new Response(wire)) as unknown as typeof fetch;
      globalThis.fetch = fakeFetch;
      const fake = stub();
      fake.sdk.stream = () =>
        (async function* () {
          // Simulate the pinned SDK consuming and dropping hosted tool metadata.
          await (await fetch("https://chatgpt.com/backend-api/codex/responses")).text();
          yield { type: "done", reason: "stop", message: message() };
        })();
      try {
        const result = await runCheck(fake.sdk, { model: "stub", credentials });
        expect(result.stop).toBe(true);
        expect(result.requests).toBe(1);
        expect(result.rows[2]?.status).toBe("STOP");
        expect(result.toolEvidence).toHaveLength(0);
        expect(JSON.stringify(result)).not.toContain("secret-id");
        expect(globalThis.fetch).toBe(fakeFetch);
      } finally {
        globalThis.fetch = original;
      }
    });
  }

  test("only unoffered payload tools or returned calls set STOP, never execute", async () => {
    const unexpected = message(true);
    const call = unexpected.content[1];
    if (call?.type === "toolCall") call.name = "shell";
    const result = await runCheck(stub([unexpected]).sdk, { model: "stub", credentials, attemptsPerCall: 1 });
    expect(result.stop).toBe(true);
    expect(result.toolEvidence).toHaveLength(0);
    const fake = stub();
    fake.sdk.stream = (_model, _context, opts) =>
      (async function* () {
        await opts.onPayload?.({ instructions: "injected", tools: [{ type: "web_search" }] }, model);
        yield { type: "done", reason: "stop", message: message() };
      })();
    expect((await runCheck(fake.sdk, { model: "stub", credentials })).stop).toBe(true);
  });

  test("injection is hashed/noted, repaired by hook, not STOP", () => {
    const summary = summarizePayload({ instructions: "extra original", tools: [] }, "original", []);
    expect(summary.instructionsEqual).toBe(false);
    expect(summary.injectionBytes).toBe(6);
    expect(JSON.stringify(summary)).not.toContain("extra original");
  });

  test("recursive redaction discards unknown/nested errors and secret headers", () => {
    const value = redactEvidence({
      nested: {
        access_token: "new-secret",
        refresh: "new-refresh",
        id_token: "new-id",
        accountId: "acct",
        error: { message: "partial new-token" },
      },
      headers: { cookie: "bad", session_id: "sid", "retry-after": "2" },
      text: "Bearer xyz eyJabc.def.ghi",
    });
    const encoded = JSON.stringify(value);
    for (const secret of [
      "new-secret",
      "new-refresh",
      "new-id",
      "acct",
      "partial",
      "bad",
      "sid",
      "xyz",
      "eyJabc.def.ghi",
    ])
      expect(encoded).not.toContain(secret);
    expect(encoded).toContain("retry-after");
  });

  test("conservative SDK retries reserve <=8 physical requests, sample2 unknown", async () => {
    const fake = stub();
    const result = await runCheck(fake.sdk, { model: "stub", credentials });
    expect(result.reservedRequests).toBe(8);
    expect(result.requests).toBe(2);
    expect(result.rows[5]?.answer).toContain("sample2 unobserved");
    expect(result.rows[5]?.answer).toContain("prefix changed; not a cache verdict");
    expect(result.rows[5]?.status).toBe("unknown");
  });

  test("missing usage is unknown, not fabricated reasoning or cache hits", async () => {
    const reply = message();
    reply.usage = { ...reply.usage, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
    const result = await runCheck(stub([reply, reply, reply]).sdk, {
      model: "stub",
      credentials,
      attemptsPerCall: 1,
    });
    expect(result.rows[4]?.status).toBe("unknown");
    expect(result.rows[5]?.status).toBe("unknown");
    expect(result.rows[4]?.evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ totalTokens: null, input: null, cacheRead: null, cacheWrite: null }),
      ]),
    );
    expect(result.rows[5]?.answer).toContain("unknown");
  });

  test("bounded stream and abort always clean disposable sandbox", async () => {
    let root = "";
    const fake = stub();
    fake.sdk.stream = (_model, _context, opts) =>
      (async function* () {
        await opts.onPayload?.({ instructions: "", tools: [] }, model);
        yield { type: "text_delta", contentIndex: 0, delta: "x".repeat(1024), partial: message() };
      })();
    const result = await runCheck(fake.sdk, {
      model: "stub",
      credentials,
      maxBytes: 512,
      onFixture: (path) => {
        root = path;
      },
    });
    expect(result.stop).toBe(false);
    expect(result.notes).toContain("response bound or abort");
    expect(await lstat(root).catch(() => null)).toBeNull();
    const abort = new AbortController();
    abort.abort();
    const other = stub();
    await runCheck(other.sdk, { model: "stub", credentials, signal: abort.signal });
    expect(other.contexts).toHaveLength(0);
  });

  test("revu-only auth, atomic modes, symlink and unsafe-mode refusal", async () => {
    const home = await mkdtemp(join(tmpdir(), "revu-codex-auth-test-"));
    try {
      const path = authPath(home);
      await atomicAuth(path, credentials, home);
      expect((await lstat(path)).mode & 0o777).toBe(0o600);
      expect((await readAuth(path, home)).access).toBe(credentials.access);
      expect(await readFile(path, "utf8")).toContain(credentials.refresh);
      await chmod(path, 0o644);
      await expect(readAuth(path, home)).rejects.toThrow("unsafe auth");
      await expect(readAuth(join(home, ".codex/auth.json"), home)).rejects.toThrow("revu-owned");
      await rm(path);
      await symlink(join(home, "missing"), path);
      await expect(readAuth(path, home)).rejects.toThrow();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("separate sample2 mode measures identical prefixes within hidden retry cap", async () => {
    const first = message();
    const second = message();
    second.usage.cacheRead = 11;
    const fake = stub([first, second]);
    const result = await runCheck(fake.sdk, { model: "stub", credentials, mode: "samples" });
    expect(fake.contexts).toHaveLength(2);
    expect(fake.contexts[0]).toEqual(fake.contexts[1]);
    expect(fake.options[0]?.sessionId).toBe(fake.options[1]?.sessionId);
    expect(result.rows[5]?.answer).toContain("sample2 11");
    expect(result.rows[5]?.status).toBe("observed");
    expect(result.reservedRequests).toBe(8);
  });

  test("HTTP/no-tool rejection is note-and-handle, preserves safe limit hooks", async () => {
    const fake = stub();
    fake.sdk.stream = (_model, context, opts) =>
      (async function* () {
        await opts.onPayload?.({ instructions: context.systemPrompt, tools: [] }, model);
        await opts.onResponse?.(
          {
            status: 429,
            headers: {
              "retry-after": "123",
              "x-reset": "456",
              cookie: "cookie-secret-value",
              "rate-token": "789",
              "x-account-limit": "99",
              "x-codex-used-percent": "75.5",
              "x-window-minutes": "300",
              "content-type": "text/event-stream",
              "x-quota-label": "owner-private-value",
            },
          },
          model,
        );
        yield {
          type: "error",
          reason: "error",
          error: { ...message(), errorMessage: "new token not known" },
        };
      })();
    const result = await runCheck(fake.sdk, { model: "stub", credentials });
    expect(result.stop).toBe(false);
    expect(result.rows[7]?.evidence).toEqual([
      {
        status: 429,
        retryAfterPresent: true,
        resetHeaderPresent: true,
        retryAfterSeconds: 123,
        numericHeaders: {
          "retry-after": 123,
          "x-reset": 456,
          "x-codex-used-percent": 75.5,
          "x-window-minutes": 300,
        },
        headerNames: [
          "retry-after",
          "x-reset",
          "x-codex-used-percent",
          "x-window-minutes",
          "content-type",
          "x-quota-label",
        ],
        headerNamesOmitted: 0,
        headersOmitted: 0,
      },
    ]);
    expect(JSON.stringify(result)).not.toContain("new token");
    expect(JSON.stringify(result)).not.toContain("cookie-secret-value");
    expect(JSON.stringify(result)).not.toContain("owner-private-value");
    expect(result.rows[7]?.consequence).toContain("classification remains unknown");
    expect(result.rows[7]?.answer).toContain("error.code/resets_at");
  });

  test("header-name inventory is bounded with explicit omissions and no header values", async () => {
    const fake = stub();
    fake.sdk.stream = (_model, _context, opts) =>
      (async function* () {
        await opts.onResponse?.(
          {
            status: 429,
            headers: Object.fromEntries(
              Array.from({ length: 140 }, (_, index) => [`x-label-${index}`, "private-value"]),
            ),
          },
          model,
        );
        yield { type: "done", reason: "stop", message: message() };
      })();
    const result = await runCheck(fake.sdk, { model: "stub", credentials });
    expect(result.rows[7]?.evidence).toEqual([
      expect.objectContaining({
        headerNames: Array.from({ length: 16 }, (_, index) => `x-label-${index}`),
        headerNamesOmitted: 112,
        headersOmitted: 12,
        numericHeaders: {},
      }),
    ]);
    expect(JSON.stringify(redactEvidence(result))).not.toContain("private-value");
  });

  test("timeout abort closes cooperative stream and removes fixture", async () => {
    const fake = stub();
    let closed = false;
    let root = "";
    fake.sdk.stream = (_model, _context, opts) =>
      (async function* () {
        try {
          await new Promise<void>((resolve) =>
            opts.signal?.addEventListener("abort", () => resolve(), { once: true }),
          );
          yield { type: "done", reason: "stop", message: message() };
        } finally {
          closed = true;
        }
      })();
    // Exercise the timer abort, not a CPU deadline before the generator starts.
    // A fixed monotonic clock keeps host load from bypassing next() entirely.
    const clock = spyOn(performance, "now").mockReturnValue(0);
    try {
      const result = await runCheck(fake.sdk, {
        model: "stub",
        credentials,
        requestMs: 5,
        onFixture: (path) => {
          root = path;
        },
      });
      expect(result.stop).toBe(false);
      expect(result.notes).toContain("response bound or abort");
      expect(closed).toBe(true);
      expect(await lstat(root).catch(() => null)).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  test("env auth cannot substitute for missing owned credentials", async () => {
    const path = authPath(testSandbox.sandbox);
    expect(path.startsWith(testSandbox.sandbox + sep)).toBe(true);
    expect(await lstat(path).catch(() => null)).toBeNull();
    const fake = stub();
    const keys = ["OPENAI_API_KEY", "PI_API_KEY"];
    const prior = keys.map((key) => process.env[key]);
    try {
      for (const key of keys) process.env[key] = "env-auth-sentinel";
      expect(
        await main(["--live", "--owner-confirm", "--auth-file", path, "--model", "stub"], {
          home: testSandbox.sandbox,
          loadSdk: async () => fake.sdk,
          output: () => undefined,
        }),
      ).toBe(2);
      expect(fake.contexts).toHaveLength(0);
    } finally {
      keys.forEach((key, index) => {
        if (prior[index] === undefined) delete process.env[key];
        else process.env[key] = prior[index];
      });
    }
  });
  test("unknown minted tokens/account IDs in serialized strings never survive", () => {
    const safe = JSON.stringify(
      redactEvidence({
        details:
          '{"access_token":"brand-new","refresh_token":"rotated","id_token":"unknown-id","account_id":"unknown-account"}',
      }),
    );
    for (const value of ["brand-new", "rotated", "unknown-id", "unknown-account"])
      expect(safe).not.toContain(value);
  });

  test("offered read_file in tool-free finalizer is noted, not executed, not STOP", async () => {
    const fake = stub([message(true), message(true)]);
    const result = await runCheck(fake.sdk, { model: "stub", credentials });
    expect(fake.contexts).toHaveLength(2);
    expect(fake.contexts[1]?.tools).toBeUndefined();
    expect(result.stop).toBe(false);
    expect(result.notes).toContain("offered tool call returned during tool-free turn: noted, not executed");
    expect(result.notes).not.toContain("unexpected backend tools: STOP");
    expect(result.toolEvidence).toHaveLength(1);
    expect(result.rows[2]?.status).toBe("unknown");
    expect(result.rows[2]?.evidence).toMatchObject({ finalizer: true, toolFreeOfferedCalls: 1 });
  });

  test("standalone offered read_file in tool-free finalizer is noted without execution", async () => {
    const fake = stub([message(true)]);
    const firstStream = fake.sdk.stream;
    let calls = 0;
    fake.sdk.stream = (selectedModel, context, opts) => {
      if (calls++ === 0) return firstStream(selectedModel, context, opts);
      fake.contexts.push(context);
      return (async function* () {
        await opts.onPayload?.(
          {
            instructions: context.systemPrompt,
            tools: context.tools?.map((tool) => ({
              type: "function",
              name: tool.name,
              parameters: tool.parameters,
            })),
          },
          model,
        );
        yield {
          type: "toolcall_end",
          contentIndex: 0,
          partial: message(),
          toolCall: { type: "toolCall", id: "x", name: "read_file", arguments: {} },
        };
        yield { type: "done", reason: "stop", message: message() };
      })();
    };
    const result = await runCheck(fake.sdk, { model: "stub", credentials });
    expect(result.stop).toBe(false);
    expect(result.notes).toContain("offered tool call returned during tool-free turn: noted, not executed");
    expect(result.toolEvidence).toHaveLength(1);
    expect(fake.contexts).toHaveLength(2);
    expect(fake.contexts[1]?.tools).toBeUndefined();
    expect(result.notes).not.toContain("unexpected backend tools: STOP");
    expect(result.rows[2]?.status).toBe("unknown");
    expect(result.rows[2]?.evidence).toMatchObject({ finalizer: true, toolFreeOfferedCalls: 1 });
  });

  test("unoffered shell in tool-free finalizer STOPs without second execution", async () => {
    const unexpected = message(true);
    const call = unexpected.content[1];
    if (call?.type === "toolCall") call.name = "shell";
    const result = await runCheck(stub([message(true), unexpected]).sdk, { model: "stub", credentials });
    expect(result.stop).toBe(true);
    expect(result.toolEvidence).toHaveLength(1);
    expect(result.notes).toContain("unexpected backend tools: STOP");
  });

  test("samples-mode read_file never offered STOPs without execution", async () => {
    const fake = stub([message(true)]);
    const result = await runCheck(fake.sdk, { model: "stub", credentials, mode: "samples" });
    expect(fake.contexts[0]?.tools).toBeUndefined();
    expect(result.stop).toBe(true);
    expect(result.toolEvidence).toHaveLength(0);
  });

  test.each([1, 2])("tool-free snapshots count %i distinct offered calls", async (count) => {
    const fake = stub([message(true)]);
    const firstStream = fake.sdk.stream;
    let requests = 0;
    fake.sdk.stream = (selectedModel, context, opts) => {
      if (requests++ === 0) return firstStream(selectedModel, context, opts);
      fake.contexts.push(context);
      return (async function* () {
        await opts.onPayload?.({ instructions: context.systemPrompt, tools: [] }, model);
        const partial = message(true);
        if (count === 2) {
          partial.content.push({ type: "toolCall", id: "second", name: "read_file", arguments: {} });
        }
        for (let index = 0; index < 2; index++)
          yield { type: "text_delta", contentIndex: 0, delta: "", partial };
        const toolCall = partial.content[count];
        if (toolCall?.type !== "toolCall") throw new Error("missing fixture call");
        yield { type: "toolcall_end", contentIndex: count, partial, toolCall };
        yield { type: "done", reason: "stop", message: partial };
      })();
    };
    const result = await runCheck(fake.sdk, { model: "stub", credentials });
    expect(fake.contexts).toHaveLength(2);
    expect(fake.contexts[1]?.tools).toBeUndefined();
    expect(result.stop).toBe(false);
    expect(result.toolEvidence).toHaveLength(1);
    expect(result.notes).not.toContain("unexpected backend tools: STOP");
    expect(
      result.notes.filter(
        (note) => note === "offered tool call returned during tool-free turn: noted, not executed",
      ),
    ).toHaveLength(1);
    expect(result.rows[2]?.status).toBe("unknown");
    expect(result.rows[2]?.evidence).toMatchObject({ finalizer: true, toolFreeOfferedCalls: count });
    expect(result.rows[2]?.answer).toContain(
      `offered calls in tool-free turns: ${count} (noted, not executed)`,
    );
  });

  test("SDK payload injection is replaced without inventing backend evidence", async () => {
    const fake = stub([message(), message()]);
    const sent: unknown[] = [];
    const expected: (string | undefined)[] = [];
    fake.sdk.stream = (streamModel, context, opts) =>
      (async function* () {
        expected.push(context.systemPrompt);
        try {
          const body = { instructions: `extra ${context.systemPrompt}` };
          const final = await applySdkPayloadHook(opts, body, streamModel);
          sent.push(final.instructions);
          yield { type: "done", reason: "stop", message: message() };
        } catch {
          const reason = opts.signal?.aborted ? "aborted" : "error";
          yield {
            type: "error",
            reason,
            error: { ...message(), stopReason: reason, errorMessage: "stub hook failure" },
          };
          return;
        }
      })();
    const result = await runCheck(fake.sdk, { model: "stub", credentials });
    const prompt = loadAgentRegistry().reviewer.prompt;
    expect(result.stop).toBe(false);
    expect(sent).toHaveLength(2);
    expect(sent).toEqual(expected);
    for (const instructions of sent) {
      expect(instructions).toBe(prompt);
      expect(instructions).not.toBe("");
    }
    expect(result.rows[1]).toMatchObject({ method: "hook", status: "observed" });
    const evidence = result.rows[1]?.evidence as unknown[];
    expect(evidence).toHaveLength(2);
    for (const entry of evidence) {
      expect(entry).toMatchObject({
        instructionsEqual: false,
        injectionBytes: 6,
        instructionsBytes: Buffer.byteLength(`extra ${prompt}`),
        instructionsHash: createHash("sha256").update(`extra ${prompt}`).digest("hex"),
      });
    }
    expect(result.notes).toContain("instruction injection noted and replaced through SDK hook");
    expect(result.notes.join(" ")).not.toContain("response bound or abort");
    expect(result.notes).not.toContain("SDK error omitted; rejection is note-and-handle");
  });

  test("throwing payload hook is a detectable SDK-shaped error negative control", async () => {
    const fake = stub([message(), message()]);
    const sent: unknown[] = [];
    const expected: (string | undefined)[] = [];
    fake.sdk.stream = (streamModel, context, opts) =>
      (async function* () {
        expected.push(context.systemPrompt);
        try {
          const delegate = opts.onPayload;
          const fail = () => {
            throw new Error("negative control");
          };
          const failingOptions: OpenAICodexResponsesOptions = {
            ...opts,
            onPayload: (body, hookModel) => {
              fail();
              return delegate?.(body, hookModel);
            },
          };
          const body = { instructions: `extra ${context.systemPrompt}` };
          const final = await applySdkPayloadHook(failingOptions, body, streamModel);
          sent.push(final.instructions);
          yield { type: "done", reason: "stop", message: message() };
        } catch {
          const reason = opts.signal?.aborted ? "aborted" : "error";
          yield {
            type: "error",
            reason,
            error: { ...message(), stopReason: reason, errorMessage: "stub hook failure" },
          };
          return;
        }
      })();
    const result = await runCheck(fake.sdk, { model: "stub", credentials });
    expect(sent).toHaveLength(0);
    expect(expected).toHaveLength(1);
    expect(result.notes).toContain("SDK error omitted; rejection is note-and-handle");
    expect(result.rows[1]).toMatchObject({ method: "hook", status: "unknown", evidence: [] });
  });

  test("cumulative partial snapshots are bounded once, not summed on every delta", async () => {
    const fake = stub();
    fake.sdk.stream = () =>
      (async function* () {
        const partial = message();
        partial.content = [{ type: "text", text: "x".repeat(1000) }];
        for (let index = 0; index < 10; index++)
          yield { type: "text_delta", contentIndex: 0, delta: "x", partial };
        yield { type: "done", reason: "stop", message: partial };
      })();
    const report = await runCheck(fake.sdk, { model: "stub", credentials, maxBytes: 2048 });
    expect(report.rows[0]?.status).toBe("observed");
    expect(report.notes).not.toContain("response bound or abort");
  });

  test("many empty events keep per-next abort registrations bounded and cleaned", async () => {
    for (const ending of ["done", "reject", "throw", "abort"] as const) {
      const fake = stub();
      const external = new AbortController();
      const outstanding = new Set<Parameters<AbortSignal["addEventListener"]>[1]>();
      let added = 0;
      let removed = 0;
      let peak = 0;
      let nextCalls = 0;
      let returns = 0;
      let lateReject: ((reason: Error) => void) | undefined;
      fake.sdk.stream = (_model, _context, opts) => {
        const signal = opts.signal;
        if (!signal) throw new Error("missing request signal");
        const add = signal.addEventListener.bind(signal);
        const remove = signal.removeEventListener.bind(signal);
        signal.addEventListener = (type, listener, options) => {
          if (type === "abort" && listener) {
            outstanding.add(listener);
            added++;
            peak = Math.max(peak, outstanding.size);
          }
          add(type, listener, options);
        };
        signal.removeEventListener = (type, listener, options) => {
          if (type === "abort" && listener && outstanding.delete(listener)) removed++;
          remove(type, listener, options);
        };
        return {
          [Symbol.asyncIterator]() {
            return {
              next(): Promise<IteratorResult<AssistantMessageEvent>> {
                nextCalls++;
                if (nextCalls <= 2048)
                  return Promise.resolve({
                    done: false,
                    value: { type: "text_delta", contentIndex: 0, delta: "", partial: message() },
                  });
                if (ending === "throw") throw new Error("fixture synchronous next failure");
                if (ending === "reject") return Promise.reject(new Error("fixture next failure"));
                if (ending === "abort") {
                  external.abort();
                  return new Promise((_resolve, reject) => {
                    lateReject = reject;
                  });
                }
                return Promise.resolve({ done: true, value: undefined });
              },
              return: async () => {
                returns++;
                return { done: true as const, value: undefined };
              },
            };
          },
        };
      };
      const report = await runCheck(fake.sdk, { model: "stub", credentials, signal: external.signal });
      lateReject?.(new Error("fixture late next failure"));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(nextCalls).toBe(2049);
      expect(added).toBe(nextCalls);
      expect(peak).toBe(1);
      expect(removed).toBe(added);
      expect(outstanding.size).toBe(0);
      expect(returns).toBe(1);
      expect(report.notes.includes("response bound or abort")).toBe(ending !== "done");
    }
  });

  test("secret-bearing evidence keys are rejected without key collisions or prototype mutation", () => {
    const input = {
      "prefix-fixture-access": 1,
      "x-codex-used-fixture-refresh": 1,
      "nested-fixture-account": { kept: 2 },
      "x-codex-used-fixture-refresh-suffix": 3,
      "[REDACTED]": 4,
      safe: { "fixture-refresh": 5, kept: "fixture-access" },
      totalTokens: 14,
      prefixEstimatedTokens: 2500,
      ...JSON.parse('{"__proto__":{"polluted":true},"constructor":6,"prototype":7}'),
    };
    const result = redactEvidence(input, [credentials.access, credentials.refresh, "fixture-account"]);
    const serialized = JSON.stringify(result);
    for (const secret of [credentials.access, credentials.refresh, "fixture-account"])
      expect(serialized).not.toContain(secret);
    expect(result).toEqual({
      "[REDACTED]": 4,
      safe: { kept: "[REDACTED]" },
      totalTokens: 14,
      prefixEstimatedTokens: 2500,
    });
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(Object.hasOwn(result as object, "__proto__")).toBe(false);
    const normalized = redactEvidence(
      { "x-codex-used-mixed-case-secret": 1, headerNames: ["x-codex-used-mixed-case-secret"] },
      ["Mixed-Case-Secret"],
    );
    expect(normalized).toEqual({ headerNames: ["x-codex-used-[REDACTED]"] });
  });

  test("standalone toolcall_end event cannot hide an unoffered tool", async () => {
    const fake = stub();
    fake.sdk.stream = () =>
      (async function* () {
        yield {
          type: "toolcall_end",
          contentIndex: 0,
          partial: message(),
          toolCall: { type: "toolCall", id: "opaque", name: "shell", arguments: {} },
        };
      })();
    const report = await runCheck(fake.sdk, { model: "stub", credentials });
    expect(report.stop).toBe(true);
    expect(report.toolEvidence).toHaveLength(0);
  });

  test("oversized unoffered snapshots STOP", async () => {
    const unexpected = message(true);
    unexpected.content.push({ type: "text", text: "x".repeat(8 * 1024 * 1024) });
    const call = unexpected.content[1];
    if (call?.type === "toolCall") call.name = "shell";
    const report = await runCheck(stub([unexpected]).sdk, { model: "stub", credentials });
    expect(report.stop).toBe(true);
    expect(report.toolEvidence).toHaveLength(0);
    expect(report.notes).toContain("unexpected backend tools: STOP");
    const path = authPath(testSandbox.sandbox);
    await atomicAuth(path, credentials, testSandbox.sandbox);
    const output: string[] = [];
    try {
      expect(
        await main(["--live", "--owner-confirm", "--auth-file", path, "--model", "stub"], {
          home: testSandbox.sandbox,
          loadSdk: async () => stub([unexpected]).sdk,
          output: (text) => output.push(text),
        }),
      ).toBe(3);
      expect(JSON.parse(output[0] ?? "{}").toolEvidence).toHaveLength(0);
    } finally {
      await rm(path, { force: true });
    }
  });

  test("growing snapshots require only linear serialization work", async () => {
    const fake = stub();
    let serializedCharacters = 0;
    let finalCharacters = 0;
    fake.sdk.stream = () =>
      (async function* () {
        const partial = message();
        const block = { type: "text" as const, text: "" };
        partial.content = [block];
        for (let index = 0; index < 512; index++) {
          block.text += "x".repeat(128);
          yield { type: "text_delta", contentIndex: 0, delta: "x".repeat(128), partial };
        }
        finalCharacters = block.text.length;
        yield { type: "done", reason: "stop", message: partial };
      })();
    const stringify = JSON.stringify;
    const serialization = spyOn(JSON, "stringify").mockImplementation((value) => {
      const serialized = stringify(value);
      if (serialized?.includes("xxxx")) serializedCharacters += serialized.length;
      return serialized;
    });
    try {
      const report = await runCheck(fake.sdk, { model: "stub", credentials, maxBytes: 256 * 1024 });
      expect(report.rows[0]?.status).toBe("observed");
      expect(report.notes).not.toContain("response bound or abort");
      expect(finalCharacters).toBe(65536);
      // Counts all body-bearing serializations, including standalone string scans.
      expect(serializedCharacters).toBeLessThanOrEqual(finalCharacters * 5);
    } finally {
      serialization.mockRestore();
    }
  });

  test.each(["empty deltas", "late done"])(
    "request deadline rejects immediately resolving %s",
    async (mode) => {
      const fake = stub();
      let root = "";
      let closed = false;
      let aborted = false;
      fake.sdk.stream = (_model, _context, opts) =>
        (async function* () {
          try {
            const end = performance.now() + 15;
            for (let index = 0; index < 10000 && performance.now() < end; index++) {
              const step = Math.min(end, performance.now() + 0.1);
              while (performance.now() < step) {
                /* consume the deadline without timers */
              }
              if (mode === "empty deltas")
                yield { type: "text_delta", contentIndex: 0, delta: "", partial: message() };
            }
            yield { type: "done", reason: "stop", message: message() };
          } finally {
            closed = true;
            aborted = opts.signal?.aborted === true;
          }
        })();
      const report = await runCheck(fake.sdk, {
        model: "stub",
        credentials,
        requestMs: 5,
        maxBytes: 1024,
        onFixture: (path) => {
          root = path;
        },
      });
      expect(report.stop).toBe(false);
      expect(report.rows[0]?.status).not.toBe("observed");
      expect(report.notes).toContain("response bound or abort");
      expect(closed).toBe(true);
      expect(aborted).toBe(true);
      expect(await lstat(root).catch(() => null)).toBeNull();
    },
  );

  test.each(["read_file", "shell"])("standalone oversized %s arguments are refused", async (name) => {
    const fake = stub();
    fake.sdk.stream = () =>
      (async function* () {
        yield {
          type: "toolcall_end",
          contentIndex: 0,
          partial: message(),
          toolCall: {
            type: "toolCall",
            id: "standalone",
            name,
            arguments: { path: "x".repeat(4096) },
          },
        };
        yield { type: "done", reason: "stop", message: message(true) };
      })();
    const report = await runCheck(fake.sdk, { model: "stub", credentials, maxBytes: 1024 });
    expect(report.stop).toBe(name === "shell");
    expect(report.rows[0]?.status).not.toBe("observed");
    expect(report.toolEvidence).toHaveLength(0);
    expect(report.notes).toContain(
      name === "shell" ? "unexpected backend tools: STOP" : "response bound or abort",
    );
  });

  test("oversized delta inspects unknown names without serializing arguments", async () => {
    const fake = stub();
    let serialized = false;
    const partial = message();
    const argumentsWithTrap = {
      toJSON: () => {
        serialized = true;
        throw new Error("arguments must not be inspected for STOP");
      },
    };
    partial.content = [{ type: "toolCall", id: "unknown", name: "shell", arguments: argumentsWithTrap }];
    fake.sdk.stream = () =>
      (async function* () {
        yield { type: "text_delta", contentIndex: 0, delta: "x".repeat(4096), partial };
      })();
    const report = await runCheck(fake.sdk, { model: "stub", credentials, maxBytes: 1024 });
    expect(report.stop).toBe(true);
    expect(report.toolEvidence).toHaveLength(0);
    expect(serialized).toBe(false);
  });

  test("empty immediately resolving events yield to external cancellation", async () => {
    const fake = stub();
    const controller = new AbortController();
    let closed = false;
    let completed = false;
    fake.sdk.stream = () =>
      (async function* () {
        try {
          setImmediate(() => controller.abort());
          for (let index = 0; index < 1000; index++)
            yield { type: "text_delta", contentIndex: 0, delta: "", partial: message() };
          completed = true;
          yield { type: "done", reason: "stop", message: message() };
        } finally {
          closed = true;
        }
      })();
    const report = await runCheck(fake.sdk, { model: "stub", credentials, signal: controller.signal });
    expect(completed).toBe(false);
    expect(closed).toBe(true);
    expect(report.rows[0]?.status).not.toBe("observed");
    expect(report.toolEvidence).toHaveLength(0);
  });

  test.each(["metadata", "terminal"])("oversized %s fails closed without execution", async (kind) => {
    const fake = stub();
    fake.sdk.stream = () =>
      (async function* () {
        const partial = message();
        if (kind === "metadata") partial.model = "x".repeat(32768);
        else partial.content = [{ type: "text", text: "x".repeat(4096) }];
        if (kind === "metadata") yield { type: "text_delta", contentIndex: 0, delta: "", partial };
        yield { type: "done", reason: "stop", message: partial };
      })();
    const report = await runCheck(fake.sdk, { model: "stub", credentials, maxBytes: 2048 });
    expect(report.stop).toBe(false);
    expect(report.rows[0]?.status).not.toBe("observed");
    expect(report.notes).toContain("response bound or abort");
    expect(report.toolEvidence).toHaveLength(0);
  });

  test("all auth ancestors reject writable modes; SDK auth errors are dropped", async () => {
    const home = await mkdtemp(join(tmpdir(), "revu-codex-ancestor-"));
    try {
      const path = authPath(home);
      await atomicAuth(path, credentials, home);
      await chmod(join(home, ".config"), 0o777);
      await expect(readAuth(path, home)).rejects.toThrow("unsafe auth directory");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
    const fake = stub();
    fake.sdk.login = async () => {
      throw new Error(`access_token=${credentials.access} ${credentials.refresh} fresh-secret`);
    };
    const output: string[] = [];
    expect(
      await main(["--login", "--owner-confirm", "--auth-file", authPath(testSandbox.sandbox)], {
        loadSdk: async () => fake.sdk,
        home: testSandbox.sandbox,
        output: (text) => output.push(text),
      }),
    ).toBe(2);
    expect(output.join(" ")).not.toContain("fresh-secret");
    expect(output.join(" ")).not.toContain(credentials.access);
    expect(output.join(" ")).not.toContain(credentials.refresh);
  });
});

describe("G1.3 evidence fidelity regressions", () => {
  test("cache probes carry a large identical prefix; short probes remain unknown", async () => {
    const fake = stub([message(), message()]);
    const report = await runCheck(fake.sdk, { model: "stub", credentials, mode: "samples" });
    expect(fake.contexts[0]?.messages[0]).toEqual(fake.contexts[1]?.messages[0]);
    const prefixEvidence = report.rows[5]?.evidence as {
      prefixBytes: number;
      prefixEstimatedTokens: number;
      prefixEligible: boolean;
    };
    expect(prefixEvidence.prefixBytes).toBeGreaterThanOrEqual(8192);
    expect(prefixEvidence.prefixEstimatedTokens).toBeGreaterThanOrEqual(2048);
    expect(prefixEvidence.prefixEligible).toBe(true);
    const short = await runCheck(stub([message(), message()]).sdk, {
      model: "stub",
      credentials,
      mode: "samples",
      cachePrefix: "short",
    });
    expect(short.rows[5]?.status).toBe("unknown");
    expect(short.rows[5]?.answer).toContain("short prefix");
  });

  test("no response hook and omitted effort never invent observations", async () => {
    const fake = stub();
    fake.sdk.stream = (_model, context, opts) =>
      (async function* () {
        await opts.onPayload?.(
          {
            instructions: context.systemPrompt,
            tools: context.tools?.map((tool) => ({ type: "function", name: tool.name })),
          },
          model,
        );
        yield { type: "done", reason: "stop", message: message() };
      })();
    const report = await runCheck(fake.sdk, { model: "stub", credentials });
    expect(report.rows[6]?.evidence).toMatchObject({ reasoningSent: false });
    expect(report.rows[6]?.answer).toContain("not applied");
    expect(report.rows[7]?.status).toBe("source-derived");
    expect(report.rows[7]?.answer).toContain("No response status was observed");
    expect(report.rows[7]?.answer).not.toContain("headers are observed");
    fake.sdk.stream = () =>
      (async function* () {
        // Conditional throw keeps an AsyncIterable signature without unreachable code.
        if (Date.now() > 0) throw new Error("SDK failure before response");
        yield { type: "done", reason: "stop", message: message() };
      })();
    const failure = await runCheck(fake.sdk, { model: "stub", credentials });
    expect(failure.rows[7]?.answer).toContain("No response status was observed");
    expect(failure.rows[7]?.status).not.toBe("observed");
  });

  test("stub offline reports installed metadata without loading real pi-ai", async () => {
    const output: string[] = [];
    const fake = stub();
    let loads = 0;
    expect(
      await main(["--offline"], {
        home: testSandbox.sandbox,
        loadSdk: async () => {
          loads++;
          return fake.sdk;
        },
        output: (text) => output.push(text),
      }),
    ).toBe(0);
    expect(loads).toBe(1);
    const report = JSON.parse(output[0] ?? "{}");
    expect(report.version).toBeUndefined();
    expectRuntime(report.runtime, "injected");
    expect(report.rows).toHaveLength(9);
    expect(report.modelsKnown).toBeGreaterThan(0);
  });
});
