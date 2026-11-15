import { afterEach, expect, spyOn, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import {
  CODEX_LOGIN_EXPIRED,
  CodexAuth,
  CodexAuthInterruptedError,
  type CodexAuthOptions,
} from "../src/runner/codex-auth.ts";
import { withCodexAuthLock } from "../src/runner/codex-auth-lock.ts";
import {
  CodexCredentialStore,
  type CodexCredentials,
  type CodexPersistenceStep,
} from "../src/runner/codex-credentials.ts";
import { CodexLoginFailure, CodexOAuthCancelled, isolatedCodexOAuth } from "../src/runner/codex-isolation.ts";
import { codexFixture } from "./helpers/codex-fixture.ts";

test("login diagnostic preserves classified OAuth and both interruption identities", async () => {
  for (const error of [
    new CodexLoginFailure("sdk-initialization"),
    new CodexOAuthCancelled("SIGTERM"),
    new CodexAuthInterruptedError("interrupted"),
  ]) {
    const { auth } = fixture(async () => {
      throw error;
    });
    await expect(auth.login(diagnosticLoginUI)).rejects.toBe(error);
  }
});
const roots: string[] = [];
const diagnosticLoginUI = {
  interactive: true as const,
  authorize() {},
  async readCode() {
    return "ok";
  },
};
test("login diagnostic distinguishes lock preflight, OAuth completion and storage save", async () => {
  const secret = "secret-code-pkce-state-token";
  const preflight = fixture(async () => {
    throw new Error("must not call OAuth");
  });
  const spy = spyOn(preflight.store, "prepare").mockImplementation(() => {
    throw new Error(secret);
  });
  try {
    const error = await preflight.auth.login(diagnosticLoginUI).catch((error: Error) => error);
    expect(error).toBeInstanceOf(CodexLoginFailure);
    expect(error).toMatchObject({ category: "store-lock" });
    expect(String(error)).not.toContain(secret);
    expect((error as Error).cause).toBeUndefined();
  } finally {
    spy.mockRestore();
  }
  const oauth = fixture(async () => {
    throw new Error(secret);
  });
  const oauthError = await oauth.auth.login(diagnosticLoginUI).catch((error: Error) => error);
  expect(oauthError).toBeInstanceOf(CodexLoginFailure);
  expect(oauthError).toMatchObject({ category: "oauth-completion" });
  expect(String(oauthError)).not.toContain(secret);
  expect((oauthError as Error).cause).toBeUndefined();
  const invalid = fixture(async () => ({ access: "", refresh: "", expires: 0 }));
  await expect(invalid.auth.login(diagnosticLoginUI)).rejects.toMatchObject({ category: "oauth-completion" });
  const persistence = fixture(
    async () => rotated,
    () => {
      throw new Error(secret);
    },
  );
  const error = await persistence.auth.login(diagnosticLoginUI).catch((error) => error);
  expect(error).toMatchObject({ category: "storage-save" });
  expect(String(error)).not.toContain(secret);
  expect(error.cause).toBeUndefined();
});
for (const [name, options] of [
  ["zero timeout", { timeoutMs: 0 }],
  ["negative timeout", { timeoutMs: -1 }],
  ["NaN timeout", { timeoutMs: Number.NaN }],
  ["infinite timeout", { timeoutMs: Number.POSITIVE_INFINITY }],
  ["negative infinite timeout", { timeoutMs: Number.NEGATIVE_INFINITY }],
  ["NaN deadline", { deadline: Number.NaN }],
  ["infinite deadline", { deadline: Number.POSITIVE_INFINITY }],
  ["negative infinite deadline", { deadline: Number.NEGATIVE_INFINITY }],
  ["string deadline", { deadline: "not-a-deadline" as unknown as number }],
  ["null deadline", { deadline: null as unknown as number }],
] satisfies [string, CodexAuthOptions][])
  test(`login preserves invalid-option error without I/O or resources: ${name}`, async () => {
    let oauthCalls = 0;
    const { store, auth } = fixture(async () => {
      oauthCalls++;
      return rotated;
    });
    const controller = new AbortController();
    const listeners = [process.listeners("SIGINT"), process.listeners("SIGTERM")];
    const storeSpies = [
      spyOn(store, "prepare"),
      spyOn(store, "checkPrivateFile"),
      spyOn(store, "read"),
      spyOn(store, "readSnapshot"),
      spyOn(store, "writeLocked"),
      spyOn(store, "logoutLocked"),
    ];
    const timer = spyOn(globalThis, "setTimeout");
    const subscribe = spyOn(controller.signal, "addEventListener");
    try {
      const error = await auth
        .login(diagnosticLoginUI, { ...options, signal: controller.signal })
        .catch((error: unknown) => error);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(CodexLoginFailure);
      expect(error).toMatchObject({ message: "Codex authentication invalid deadline" });
      expect((error as Error).constructor).toBe(Error);
      expect((error as Error).cause).toBeUndefined();
      for (const spy of storeSpies) expect(spy).not.toHaveBeenCalled();
      expect(oauthCalls).toBe(0);
      expect(timer).not.toHaveBeenCalled();
      expect(subscribe).not.toHaveBeenCalled();
      expect([process.listeners("SIGINT"), process.listeners("SIGTERM")]).toEqual(listeners);
    } finally {
      for (const spy of storeSpies) spy.mockRestore();
      timer.mockRestore();
      subscribe.mockRestore();
    }
  });
for (const reason of ["abort", "elapsed deadline"] as const)
  test(`login ${reason} remains interrupted and disposes operation resources`, async () => {
    let oauthCalls = 0;
    const { store, auth } = fixture(async () => {
      oauthCalls++;
      return rotated;
    });
    const controller = new AbortController();
    if (reason === "abort") controller.abort();
    const listeners = [process.listeners("SIGINT"), process.listeners("SIGTERM")];
    const prepare = spyOn(store, "prepare");
    const timer = spyOn(globalThis, "setTimeout");
    const clear = spyOn(globalThis, "clearTimeout");
    const subscribe = spyOn(controller.signal, "addEventListener");
    const unsubscribe = spyOn(controller.signal, "removeEventListener");
    try {
      const error = await auth
        .login(diagnosticLoginUI, {
          signal: controller.signal,
          ...(reason === "elapsed deadline" ? { deadline: Date.now() - 1 } : {}),
        })
        .catch((error: unknown) => error);
      expect(error).toBeInstanceOf(CodexAuthInterruptedError);
      expect(error).toMatchObject({ message: "Codex authentication cancelled" });
      expect(prepare).not.toHaveBeenCalled();
      expect(oauthCalls).toBe(0);
      expect(timer).toHaveBeenCalledTimes(1);
      expect(clear).toHaveBeenCalledWith(timer.mock.results[0]?.value);
      expect(subscribe).toHaveBeenCalledTimes(1);
      expect(unsubscribe).toHaveBeenCalledWith("abort", subscribe.mock.calls[0]?.[1]);
      expect([process.listeners("SIGINT"), process.listeners("SIGTERM")]).toEqual(listeners);
    } finally {
      prepare.mockRestore();
      timer.mockRestore();
      clear.mockRestore();
      subscribe.mockRestore();
      unsubscribe.mockRestore();
    }
  });
test("login lock contention remains interrupted and a later login can save", async () => {
  let oauthCalls = 0;
  const { store, auth } = fixture(async () => {
    oauthCalls++;
    return rotated;
  });
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const held = withCodexAuthLock(store, async () => {
    entered();
    await barrier;
  });
  try {
    await ready;
    const error = await auth.login(diagnosticLoginUI, { lockTimeoutMs: 0 }).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(CodexAuthInterruptedError);
    expect(error).toMatchObject({ message: "Codex authentication lock interrupted" });
    expect(oauthCalls).toBe(0);
  } finally {
    release();
    await held;
  }
  await auth.login(diagnosticLoginUI);
  expect(oauthCalls).toBe(1);
  expect(store.read()).toEqual(rotated);
});
const now = 1_000_000;
const original = { access: "old", refresh: "old-refresh", expires: now + 300_000, accountId: "old-account" };
const rotated = {
  access: "rotated",
  refresh: "rotated-refresh",
  expires: now + 600_000,
  accountId: "new-account",
};
function fixture(
  oauth: NonNullable<NonNullable<ConstructorParameters<typeof CodexAuth>[2]>["oauth"]>,
  fault?: (step: CodexPersistenceStep) => void,
) {
  const home = codexFixture("revu-codex-auth-");
  roots.push(home);
  const store = new CodexCredentialStore(
    {
      home,
      authFile: join(home, "private", "auth.json"),
      repositoryRoots: [],
      context: { kind: "owner-local" },
    },
    fault,
  );
  return { store, auth: new CodexAuth(store, { kind: "owner-local" }, { oauth, now: () => now }) };
}
for (const action of ["login", "refresh", "logout"] as const)
  test(`already-expired deadline prevents ${action}`, async () => {
    let calls = 0;
    const { store, auth } = fixture(async () => {
      calls++;
      return rotated;
    });
    await store.write(original);
    const options = { deadline: Date.now() - 1 };
    const pending =
      action === "login"
        ? auth.login(
            {
              interactive: true,
              authorize() {},
              async readCode() {
                return "fake";
              },
            },
            options,
          )
        : action === "logout"
          ? auth.logout(options)
          : auth.task().acquire(options);
    await expect(pending).rejects.toThrow("cancelled");
    expect(calls).toBe(0);
    expect(store.read()).toEqual(original);
  });
for (const action of ["login", "refresh"] as const)
  test(`deadline during awaited worker termination prevents ${action}`, async () => {
    let entered!: () => void;
    const terminating = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let drain!: () => void;
    const barrier = new Promise<void>((resolve) => {
      drain = resolve;
    });
    let terminated = false;
    let signal: AbortSignal | undefined;
    const { store, auth } = fixture((options) => {
      signal = options.signal;
      return isolatedCodexOAuth(options, {
        createWorker(data) {
          const worker = new Worker(new URL("./fixtures/codex-oauth-worker.ts", import.meta.url), {
            workerData: { ...data, entry: "fixture" },
            stdout: true,
            stderr: true,
          });
          const terminate = worker.terminate.bind(worker);
          spyOn(worker, "terminate").mockImplementation(async () => {
            entered();
            await barrier;
            const result = await terminate();
            terminated = true;
            return result;
          });
          return worker;
        },
      });
    });
    await store.write({ ...original, refresh: "ok" });
    const deadline = Date.now() + 500;
    const pending =
      action === "login"
        ? auth.login(
            {
              interactive: true,
              authorize() {},
              async readCode() {
                return "fake";
              },
            },
            { deadline },
          )
        : auth.task().acquire({ deadline });
    const outcome = pending.catch((error: Error) => error);
    try {
      await terminating;
      await Bun.sleep(Math.max(0, deadline - Date.now()) + 20);
      expect(signal?.aborted).toBe(true);
      await expect(store.logout({ timeoutMs: 30 })).rejects.toThrow("Timed out");
      expect(terminated).toBe(false);
    } finally {
      drain();
    }
    expect(((await outcome) as Error).message).toBe(
      action === "refresh" ? CODEX_LOGIN_EXPIRED : "Codex authentication cancelled",
    );
    expect(terminated).toBe(true);
    expect(store.read()?.access).toBe("old");
  });
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
for (const step of ["write", "file-sync", "rename", "directory-sync"] as const)
  test(`deadline crossed at ${step} drains synchronous commit before cancellation`, async () => {
    let active = false;
    let time = Date.now();
    const { store, auth } = fixture(
      async () => rotated,
      (point) => {
        if (active && point === step) time += 10000;
      },
    );
    await store.write(original);
    const clock = spyOn(Date, "now").mockImplementation(() => time);
    try {
      active = true;
      await expect(auth.task().acquire({ deadline: time + 10000 })).rejects.toThrow(CODEX_LOGIN_EXPIRED);
      expect(store.read()).toEqual(rotated);
    } finally {
      clock.mockRestore();
    }
    await auth.logout();
    expect(store.read()).toBeNull();
  });

test("worker result accepted before abort is refused after awaited termination", async () => {
  const controller = new AbortController();
  let terminating!: () => void;
  const entered = new Promise<void>((resolve) => {
    terminating = resolve;
  });
  let drain!: () => void;
  const barrier = new Promise<void>((resolve) => {
    drain = resolve;
  });
  let terminated = false;
  const { store, auth } = fixture((options) =>
    isolatedCodexOAuth(options, {
      createWorker(data) {
        const worker = new Worker(new URL("./fixtures/codex-oauth-worker.ts", import.meta.url), {
          workerData: { ...data, entry: "fixture" },
          stdout: true,
          stderr: true,
        });
        const terminate = worker.terminate.bind(worker);
        spyOn(worker, "terminate").mockImplementation(async () => {
          terminating();
          await barrier;
          const result = await terminate();
          terminated = true;
          return result;
        });
        return worker;
      },
    }),
  );
  await store.write({ ...original, refresh: "ok" });
  const task = auth.task();
  const pending = task.acquire({ signal: controller.signal });
  await entered;
  controller.abort();
  await expect(store.logout({ timeoutMs: 30 })).rejects.toThrow("Timed out");
  expect(terminated).toBe(false);
  drain();
  await expect(pending).rejects.toThrow(CODEX_LOGIN_EXPIRED);
  expect(terminated).toBe(true);
  expect(store.read()?.access).toBe("old");
  // A fresh deadline must not resurrect this task or start another worker.
  await expect(task.acquire()).rejects.toThrow(CODEX_LOGIN_EXPIRED);
  await auth.logout();
  expect(store.read()).toBeNull();
});
test("replacement with identical token fields is still a new credential generation", async () => {
  let calls = 0;
  const { store, auth } = fixture(async () => {
    calls++;
    return rotated;
  });
  const healthy = { ...original, expires: now + 600000 };
  await store.write(healthy);
  const task = auth.task();
  const old = await task.acquire();
  await store.write(healthy);
  const fresh = await task.rejected(old);
  expect(fresh.generation).not.toBe(old.generation);
  expect(fresh.credentials).toEqual(healthy);
  expect(calls).toBe(0);
});
for (const offset of [0, 1])
  test(`expired replacement after clock jump refreshes once (offset ${offset})`, async () => {
    let clock = now;
    let calls = 0;
    const { store } = fixture(async () => rotated);
    const auth = new CodexAuth(
      store,
      { kind: "owner-local" },
      {
        now: () => clock,
        oauth: async (options) => {
          calls++;
          expect(options.credentials).toEqual(rotated);
          return { ...rotated, access: "after-jump", expires: clock + 600_000 };
        },
      },
    );
    await store.write({ ...original, expires: now + 600_000 });
    const task = auth.task();
    const rejected = await task.acquire();
    await store.write(rotated);
    clock = rotated.expires + offset;
    const result = await task.rejected(rejected);
    expect(result.credentials.access).toBe("after-jump");
    expect(result.credentials.expires).toBeGreaterThan(clock);
    expect(calls).toBe(1);
    expect(store.read()).toEqual(result.credentials);
  });
test("rotated fields replace rather than merge missing account metadata", async () => {
  const { accountId: _, ...withoutAccount } = rotated;
  const { store, auth } = fixture(async () => withoutAccount);
  await store.write(original);
  expect((await auth.task().acquire()).credentials).toEqual(withoutAccount);
  expect(store.read()).toEqual(withoutAccount);
});
test("exact five-minute boundary refreshes all rotated fields once; later expiry does not", async () => {
  let calls = 0;
  let commits = 0;
  const { store, auth } = fixture(
    async (options) => {
      calls++;
      expect(options.credentials).toEqual(original);
      return rotated;
    },
    (step) => {
      if (step === "rename") commits++;
    },
  );
  await store.write({ ...original, expires: original.expires + 1 });
  commits = 0;
  const task = auth.task();
  expect((await task.acquire()).credentials.expires).toBe(original.expires + 1);
  expect(calls).toBe(0);
  await store.write(original);
  commits = 0;
  const lease = await task.acquire();
  expect(lease.credentials).toEqual(rotated);
  expect(store.read()).toEqual(rotated);
  expect(calls).toBe(1);
  expect(commits).toBe(1);
  await task.acquire();
  expect(calls).toBe(1);
});
test("proactive refresh does not consume task's single reactive allowance", async () => {
  let calls = 0;
  const { store, auth } = fixture(async () => ({ ...rotated, access: `access-${++calls}` }));
  await store.write(original);
  const task = auth.task();
  const first = await task.acquire();
  const second = await task.rejected(first);
  expect(calls).toBe(2);
  expect(second.credentials.access).toBe("access-2");
  await expect(task.rejected(second)).rejects.toThrow(CODEX_LOGIN_EXPIRED);
  expect(calls).toBe(2);
});
test("rejected generation reuses a newer login; deleted credentials never resurrect", async () => {
  let calls = 0;
  const { store, auth } = fixture(async () => {
    calls++;
    return rotated;
  });
  await store.write({ ...original, expires: now + 600_000 });
  const task = auth.task();
  const rejected = await task.acquire();
  await store.write(rotated);
  expect((await task.rejected(rejected)).credentials).toEqual(rotated);
  expect(calls).toBe(0);
  const other = auth.task();
  const lease = await other.acquire();
  await auth.logout();
  await expect(other.rejected(lease)).rejects.toThrow(CODEX_LOGIN_EXPIRED);
  expect(store.read()).toBeNull();
  expect(calls).toBe(0);
});
test("failed or invalid refresh is terminal and emits only the exact safe diagnostic", async () => {
  for (const invalid of [false, true]) {
    let calls = 0;
    const { store, auth } = fixture(async () => {
      calls++;
      if (invalid) return { ...rotated, refresh: "" };
      throw new Error("SDK fake-secret-token");
    });
    await store.write(original);
    const task = auth.task();
    for (let i = 0; i < 2; i++) {
      const error = await task.acquire().catch((e: Error) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe("ChatGPT login expired; run `revu auth login openai-codex`");
      expect((error as Error).cause).toBeUndefined();
    }
    expect(calls).toBe(1);
    expect(store.read()).toEqual(original);
  }
});
test("failed parent persistence is a safe terminal refresh failure", async () => {
  let active = false;
  let calls = 0;
  const { store, auth } = fixture(
    async () => {
      calls++;
      return rotated;
    },
    (step) => {
      if (active && step === "file-sync") throw new Error("fake-secret-storage");
    },
  );
  await store.write(original);
  active = true;
  const task = auth.task();
  const error = await task.acquire().catch((e: Error) => e);
  expect((error as Error).message).toBe("ChatGPT login expired; run `revu auth login openai-codex`");
  expect((error as Error).cause).toBeUndefined();
  await expect(task.acquire()).rejects.toThrow(CODEX_LOGIN_EXPIRED);
  expect(calls).toBe(1);
  expect(store.read()).toEqual(original);
});
test("status never refreshes and non-local contexts refuse before SDK work", async () => {
  let calls = 0;
  const { store, auth } = fixture(async () => {
    calls++;
    return rotated;
  });
  await store.write(original);
  expect(auth.status()).toEqual({ loggedIn: true, expires: original.expires, accountId: "ount" });
  expect(calls).toBe(0);
  for (const kind of ["hosted", "multi-user", "on-behalf"] as const)
    expect(
      () =>
        new CodexAuth(
          store,
          { kind },
          {
            oauth: async () => {
              calls++;
              return rotated;
            },
          },
        ),
    ).toThrow("owner-local");
  expect(calls).toBe(0);
});
test("abort before persistence rejects late OAuth result; abort inside commit drains it", async () => {
  const controller = new AbortController();
  let complete!: (value: CodexCredentials) => void;
  const { store, auth } = fixture(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  await store.write(original);
  const pending = auth.task().acquire({ signal: controller.signal });
  controller.abort();
  complete(rotated);
  await expect(pending).rejects.toThrow(CODEX_LOGIN_EXPIRED);
  expect(store.read()).toEqual(original);
  for (const step of ["write", "file-sync", "rename", "directory-sync"] as const) {
    const cancel = new AbortController();
    let active = false;
    const f = fixture(
      async () => rotated,
      (point) => {
        if (active && step === point) cancel.abort();
      },
    );
    await f.store.write(original);
    active = true;
    await expect(f.auth.task().acquire({ signal: cancel.signal })).rejects.toThrow(CODEX_LOGIN_EXPIRED);
    expect(f.store.read()).toEqual(rotated);
    await f.auth.logout();
    expect(f.store.read()).toBeNull();
  }
});
