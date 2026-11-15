import { expect, spyOn, test } from "bun:test";
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDefaultCodexAuth, runAuthCommand } from "../src/cli/auth.ts";
import { ConfigSchema } from "../src/config.ts";
import { CodexAuth, CodexAuthInterruptedError } from "../src/runner/codex-auth.ts";
import { CODEX_ROTATION_WARNING } from "../src/runner/codex-capabilities.ts";
import { CodexCredentialStore } from "../src/runner/codex-credentials.ts";
import { CodexLoginFailure, CodexOAuthCancelled, isolatedCodexOAuth } from "../src/runner/codex-isolation.ts";
import { CodexStoreSelectionError } from "../src/runner/codex-route.ts";
import { codexFixture } from "./helpers/codex-fixture.ts";

test("login diagnostic CLI uses only fixed category messages and honest interruption", async () => {
  const home = codexFixture("login-diagnostic-table-");
  const secret = "secret-code-pkce-state-token";
  try {
    const auth = createDefaultCodexAuth({ home });
    for (const category of [
      "callback-host",
      "worker-start",
      "sdk-initialization",
      "authorization-handoff",
      "oauth-completion",
      "browser-handoff",
      "owner-input",
      "protocol",
      "timeout",
      "store-lock",
      "storage-save",
    ] as const) {
      const error = new CodexLoginFailure(category);
      error.message = secret;
      error.stack = secret;
      error.cause = secret;
      const spy = spyOn(auth, "login").mockRejectedValue(error);
      try {
        const result = await runAuthCommand("login", "openai-codex", {
          auth,
          interactive: true,
          ci: false,
          ui,
          stdout() {},
        });
        expect(result.ok).toBe(false);
        expect(result.text).toContain(
          category === "protocol" ? "protocol/execution" : category === "timeout" ? "timed out" : category,
        );
        expect(result.text).not.toContain(secret);
        expect(result.text.includes("chmod")).toBe(category === "store-lock" || category === "storage-save");
      } finally {
        spy.mockRestore();
      }
    }
    for (const error of [
      new Error(secret),
      { category: "sdk-initialization", message: secret },
      secret,
      new CodexAuthInterruptedError(secret),
      new CodexOAuthCancelled(),
      new CodexLoginFailure("__proto__" as never),
    ]) {
      const spy = spyOn(auth, "login").mockRejectedValue(error);
      try {
        const result = await runAuthCommand("login", "openai-codex", {
          auth,
          interactive: true,
          ci: false,
          ui,
          stdout() {},
        });
        expect(typeof result.text).toBe("string");
        expect(result.text).not.toContain(secret);
        expect(result.text).not.toContain("permissions");
        expect(result.text).not.toContain("cancelled");
        expect(result.text).toContain(
          error instanceof CodexAuthInterruptedError || error instanceof CodexOAuthCancelled
            ? "interrupted"
            : "Codex login failed;",
        );
      } finally {
        spy.mockRestore();
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
for (const selection of ["unknown", "ambiguous", "reserved", "relative"] as const) {
  test(`production login preserves safe ${selection} selection guidance without auth mutation`, async () => {
    const home = codexFixture("auth-cli-selection-");
    try {
      const config = join(home, "config.toml");
      const preload = join(home, "offline.ts");
      const marker = join(home, "AUTH_CALLED");
      const authModule = new URL("../src/runner/codex-auth.ts", import.meta.url).href;
      writeFileSync(
        preload,
        `import { CodexAuth } from ${JSON.stringify(authModule)};
import { writeFileSync } from "node:fs";
Object.defineProperty(process.stdin, "isTTY", { value: true });
Object.defineProperty(process.stdout, "isTTY", { value: true });
delete process.env.CI;
const deny = () => { writeFileSync(${JSON.stringify(marker)}, "called"); throw new Error("AUTH_CANARY"); };
CodexAuth.prototype.login = async () => deny();
globalThis.fetch = deny;
`,
      );
      writeFileSync(
        config,
        selection === "reserved"
          ? '[engine.direct.endpoints.one]\ntransport = "openai-codex"\n'
          : selection === "relative"
            ? '[engine.direct.endpoints.one]\ntransport = "openai-codex"\nauth_file = "relative-CANARY.json"\n'
            : '[engine.direct.endpoints."one-canary"]\ntransport = "openai-codex"\nauth_file = "~/.config/revu/selection-one/auth.json"\n[engine.direct.endpoints."two-canary"]\ntransport = "openai-codex"\nauth_file = "~/.config/revu/selection-two/auth.json"\n',
      );
      const before = readdirSync(home, { recursive: true }).sort();
      const child = Bun.spawn(
        [
          process.execPath,
          "--preload",
          preload,
          new URL("../src/cli/index.ts", import.meta.url).pathname,
          "--config",
          config,
          "auth",
          "login",
          "openai-codex",
          ...(selection === "unknown" ? ["--endpoint", "missing-canary"] : []),
        ],
        { cwd: home, env: process.env, stdout: "pipe", stderr: "pipe" },
      );
      const [out, err, exit] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(exit).toBe(1);
      expect(err).toBe("");
      expect(existsSync(marker)).toBe(false);
      expect(readdirSync(home, { recursive: true }).sort()).toEqual(before);
      for (const store of ["selection-one", "selection-two", "auth", "auth-owner"])
        expect(existsSync(join(process.env.HOME as string, ".config/revu", store))).toBe(false);
      expect(out).not.toContain("CANARY");
      expect(out).not.toContain("canary");
      expect(out).not.toContain(CODEX_ROTATION_WARNING);
      expect(out).toContain(
        selection === "unknown"
          ? "Unknown openai-codex endpoint; select a trusted configured --endpoint"
          : selection === "ambiguous"
            ? "Multiple Codex auth stores configured; select --endpoint for login/logout"
            : selection === "reserved"
              ? "explicitly configure a private host-owned store"
              : "Codex auth_file must be an absolute host-trusted path or ~/ path",
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 15000);
}

test("login selection diagnostics reject spoofed types and secret-bearing typed messages", async () => {
  const unknown = "Unknown openai-codex endpoint; select a trusted configured --endpoint";
  for (const error of [
    new Error("TOKEN_CANARY"),
    Object.assign(new Error(unknown), { name: "CodexStoreSelectionError" }),
    { name: "CodexStoreSelectionError", message: unknown },
    new CodexStoreSelectionError("TOKEN_CANARY"),
    new CodexStoreSelectionError(`${unknown} TOKEN_CANARY`),
  ]) {
    const lines: string[] = [];
    const result = await runAuthCommand("login", "openai-codex", {
      authFactory() {
        throw error;
      },
      interactive: true,
      ci: false,
      stdout: (line) => lines.push(line),
    });
    expect(result.ok).toBe(false);
    expect(lines).toEqual([
      "Codex login failed; Retry revu auth login openai-codex in an interactive owner terminal",
    ]);
  }
});

test("login diagnostic propagates worker-start through auth and CLI without raw cause", async () => {
  const home = codexFixture("login-diagnostic-");
  const lines: string[] = [];
  try {
    const auth = new CodexAuth(
      new CodexCredentialStore({
        home,
        authFile: join(home, "private/auth.json"),
        repositoryRoots: [],
        context: { kind: "owner-local" },
      }),
      { kind: "owner-local" },
      {
        oauth: (options) =>
          isolatedCodexOAuth(options, {
            createWorker() {
              throw new Error("secret-code-pkce-state-token");
            },
          }),
      },
    );
    const result = await runAuthCommand("login", "openai-codex", {
      auth,
      interactive: true,
      ci: false,
      ui,
      stdout: (line) => lines.push(line),
    });
    expect(result.ok).toBe(false);
    expect(result.text).toContain("worker-start");
    expect(result.text).not.toContain("permissions");
    expect(lines[0]).toBe(CODEX_ROTATION_WARNING);
    expect(lines).toHaveLength(2);
    expect(lines.join("\n")).not.toContain("secret-code-pkce-state-token");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("configured status enumerates distinct stores and ambiguous mutation fails before access", async () => {
  const home = codexFixture("auth-cli-stores-");
  try {
    const a = join(home, "first/auth.json");
    const b = join(home, "second/auth.json");
    const config = ConfigSchema.parse({
      engine: {
        direct: {
          endpoints: {
            one: { transport: "openai-codex", auth_file: a },
            alias: { transport: "openai-codex", auth_file: a },
            two: { transport: "openai-codex", auth_file: b },
          },
        },
      },
    });
    const accesses: string[] = [];
    const deps = {
      config,
      home,
      stdout() {},
      authFactory: (authFile?: string) => {
        if (!authFile) throw new Error("Missing selected store");
        accesses.push(authFile);
        return new CodexAuth(
          new CodexCredentialStore({
            authFile,
            home,
            repositoryRoots: [],
            context: { kind: "owner-local" },
          }),
          { kind: "owner-local" },
        );
      },
    };
    const status = await runAuthCommand("status", undefined, deps);
    expect(status.ok).toBe(true);
    expect(status.text).toContain("one, alias");
    expect(status.text).toContain("two");
    expect(accesses).toEqual([a, b]);
    accesses.length = 0;
    const ambiguous = await runAuthCommand("logout", "openai-codex", deps);
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.text).toContain("--endpoint");
    expect(accesses).toEqual([]);
    expect((await runAuthCommand("logout", "openai-codex", { ...deps, endpoint: "two" })).ok).toBe(true);
    expect(accesses).toEqual([b]);
    expect((await runAuthCommand("logout", "openai-codex", { ...deps, endpoint: "absent" })).ok).toBe(false);
    accesses.length = 0;
    expect((await runAuthCommand("status", undefined, { ...deps, context: { kind: "hosted" } })).ok).toBe(
      false,
    );
    expect(accesses).toEqual([]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("configured schema default refuses production mutation without touching the G1 store", async () => {
  const home = codexFixture("auth-cli-default-");
  try {
    const config = ConfigSchema.parse({
      engine: { direct: { endpoints: { chatgpt: { transport: "openai-codex" } } } },
    });
    let accesses = 0;
    const deps = {
      config,
      home,
      stdout() {},
      authFactory: () => {
        accesses++;
        throw new Error("must not access the checker store");
      },
    };
    for (const command of ["status", "logout"] as const) {
      const result = await runAuthCommand(command, "openai-codex", { ...deps, endpoint: "chatgpt" });
      expect(result.ok).toBe(false);
      expect(result.text).toContain("auth-owner/openai-codex.json");
    }
    expect(accesses).toBe(0);
    expect(createDefaultCodexAuth({ home }).status().loggedIn).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

for (const sibling of [
  { transport: "openai-codex" },
  { transport: "openai-codex", auth_file: "relative.json" },
])
  test(`selected auth ignores invalid sibling ${JSON.stringify(sibling)}`, async () => {
    const home = codexFixture("auth-cli-sibling-");
    try {
      const authFile = join(home, "private/auth.json");
      const config = ConfigSchema.parse({
        engine: {
          direct: {
            endpoints: {
              invalid: sibling,
              valid: { transport: "openai-codex", auth_file: authFile },
            },
          },
        },
      });
      const accesses: string[] = [];
      let oauthCalls = 0;
      const deps = {
        config,
        home,
        stdout() {},
        interactive: true,
        ci: false,
        ui,
        authFactory: (path?: string) => {
          if (!path) throw new Error("Missing selected store");
          expect(path).toBe(authFile);
          accesses.push(path);
          return new CodexAuth(
            new CodexCredentialStore({
              home,
              authFile: path,
              repositoryRoots: [],
              context: { kind: "owner-local" },
            }),
            { kind: "owner-local" },
            {
              oauth: async () => {
                oauthCalls++;
                return credentials;
              },
            },
          );
        },
      };
      for (const command of ["status", "login", "logout"] as const)
        expect((await runAuthCommand(command, "openai-codex", { ...deps, endpoint: "valid" })).ok).toBe(true);
      expect(accesses).toEqual([authFile, authFile, authFile]);
      expect(oauthCalls).toBe(1);
      accesses.length = 0;
      const status = await runAuthCommand("status", undefined, deps);
      expect(status.ok).toBe(false);
      expect(status.text).toContain("[invalid]");
      expect(status.text).toContain("[valid] openai-codex: not logged in");
      expect(accesses).toEqual([authFile]);
      expect(oauthCalls).toBe(1);
      accesses.length = 0;
      expect(
        (await runAuthCommand("logout", "openai-codex", { ...deps, endpoint: "missing" })).text,
      ).toContain("Unknown");
      expect(accesses).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

test("case aliases enumerate once and permit unqualified mutation only when they name one file", async () => {
  const home = codexFixture("auth-cli-case-");
  try {
    const lower = join(home, "private/auth.json");
    const upper = join(home, "private/AUTH.json");
    const makeStore = (authFile: string) =>
      new CodexCredentialStore({ home, authFile, repositoryRoots: [], context: { kind: "owner-local" } });
    await makeStore(lower).write(credentials);
    const insensitive = existsSync(upper);
    if (!insensitive) await makeStore(upper).write(credentials);
    const config = ConfigSchema.parse({
      engine: {
        direct: {
          endpoints: {
            lower: { transport: "openai-codex", auth_file: lower },
            upper: { transport: "openai-codex", auth_file: upper },
          },
        },
      },
    });
    let oauthCalls = 0;
    const deps = {
      config,
      home,
      stdout() {},
      interactive: true,
      ci: false,
      ui,
      authFactory: (path?: string) => {
        if (!path) throw new Error("Missing selected store");
        return new CodexAuth(
          makeStore(path),
          { kind: "owner-local" },
          {
            oauth: async () => {
              oauthCalls++;
              return credentials;
            },
          },
        );
      },
    };
    const status = await runAuthCommand("status", undefined, deps);
    expect(status.ok).toBe(true);
    expect(status.text.split("\n")).toHaveLength(insensitive ? 1 : 2);
    if (insensitive) expect(status.text).toContain("[lower, upper]");
    expect((await runAuthCommand("login", "openai-codex", deps)).ok).toBe(insensitive);
    expect(oauthCalls).toBe(insensitive ? 1 : 0);
    expect((await runAuthCommand("logout", "openai-codex", deps)).ok).toBe(insensitive);
    expect(makeStore(lower).read()).toEqual(insensitive ? null : credentials);
    expect(makeStore(upper).read()).toEqual(insensitive ? null : credentials);
    const loggedOutStatus = await runAuthCommand("status", undefined, deps);
    expect(loggedOutStatus.ok).toBe(true);
    expect(loggedOutStatus.text.split("\n")).toHaveLength(insensitive ? 1 : 2);
    if (insensitive) expect(loggedOutStatus.text).toContain("[lower, upper] openai-codex: not logged in");
    expect((await runAuthCommand("logout", "openai-codex", deps)).ok).toBe(insensitive);
    expect((await runAuthCommand("login", "openai-codex", deps)).ok).toBe(insensitive);
    expect(oauthCalls).toBe(insensitive ? 2 : 0);
    if (!insensitive) {
      for (const endpoint of ["lower", "upper"])
        expect((await runAuthCommand("logout", "openai-codex", { ...deps, endpoint })).ok).toBe(true);
      const emptyStatus = await runAuthCommand("status", undefined, deps);
      expect(emptyStatus.ok).toBe(true);
      expect(emptyStatus.text.split("\n")).toHaveLength(2);
      expect((await runAuthCommand("login", "openai-codex", deps)).ok).toBe(false);
      expect((await runAuthCommand("logout", "openai-codex", deps)).ok).toBe(false);
      expect(oauthCalls).toBe(0);
    }
    expect(makeStore(lower).read()).toEqual(insensitive ? credentials : null);
    expect(makeStore(upper).read()).toEqual(insensitive ? credentials : null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

const credentials = {
  access: "ACCESS_CANARY",
  refresh: "REFRESH_CANARY",
  expires: 1_800_000_000_000,
  accountId: "ACCOUNT_CANARY-abcd",
};
const ui = {
  interactive: true as const,
  authorize() {},
  async readCode() {
    return "CODE_CANARY";
  },
};
test("bare/provider status is local, masked, includes expiry; login/logout share the trusted store", async () => {
  const home = codexFixture("auth-cli-");
  try {
    const store = new CodexCredentialStore({
      home,
      authFile: join(home, ".config/revu/auth-owner/openai-codex.json"),
      repositoryRoots: [],
      context: { kind: "owner-local" },
    });
    let calls = 0;
    const auth = new CodexAuth(
      store,
      { kind: "owner-local" },
      {
        oauth: async () => {
          calls++;
          return credentials;
        },
      },
    );
    const lines: string[] = [];
    const deps = { auth, stdout: (line: string) => lines.push(line), interactive: true, ci: false, ui };
    expect((await runAuthCommand("status", undefined, deps)).ok).toBe(true);
    expect(lines.join("\n")).toContain("not logged in");
    expect((await runAuthCommand("login", "openai-codex", deps)).ok).toBe(true);
    expect(lines.join("\n")).toContain(CODEX_ROTATION_WARNING);
    for (const provider of [undefined, "openai-codex"]) await runAuthCommand("status", provider, deps);
    expect(calls).toBe(1);
    expect(lines.join("\n")).toContain("2027-01-15T08:00:00.000Z");
    expect(lines.join("\n")).toContain("…abcd");
    for (const canary of [credentials.access, credentials.refresh, credentials.accountId, "CODE_CANARY"])
      expect(lines.join("\n")).not.toContain(canary);
    expect(createDefaultCodexAuth({ home, repositoryRoots: [] }).status()).toEqual(auth.status());
    for (let i = 0; i < 2; i++) expect((await runAuthCommand("logout", "openai-codex", deps)).ok).toBe(true);
    expect(store.read()).toBeNull();
    expect(calls).toBe(1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
test("fake login creates and replaces private storage under child umask 000", async () => {
  const home = codexFixture("auth-cli-permissions-");
  try {
    const child = Bun.spawn(
      [process.execPath, new URL("./fixtures/codex-login-permissions.ts", import.meta.url).pathname, home],
      {
        cwd: home,
        env: process.env,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [output, error, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(error).toBe("");
    expect(exit).toBe(0);
    expect(JSON.parse(output)).toEqual({
      modes: [
        { file: 0o600, directory: 0o700 },
        { file: 0o600, directory: 0o700 },
      ],
      calls: 2,
      access: "fake-2",
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
test("provider errors and noninteractive/CI login fail before auth access", async () => {
  let accesses = 0;
  const deps = {
    authFactory: () => {
      accesses++;
      throw new Error("SECRET_CANARY");
    },
    stdout() {},
    interactive: false,
    ci: false,
  };
  for (const command of ["status", "login", "logout"] as const) {
    const result = await runAuthCommand(command, "unknown", deps);
    expect(result.ok).toBe(false);
    expect(result.text).toContain("Unknown auth provider");
  }
  for (const flags of [
    { interactive: false, ci: false },
    { interactive: true, ci: true },
  ]) {
    const result = await runAuthCommand("login", "openai-codex", { ...deps, ...flags });
    expect(result.ok).toBe(false);
    expect(result.text).toContain("interactive owner terminal outside CI");
  }
  expect(accesses).toBe(0);
  const result = await runAuthCommand("status", undefined, deps);
  expect(result.ok).toBe(false);
  expect(result.text).not.toContain("SECRET_CANARY");
});
test("failed login output never includes SDK secrets or causes", async () => {
  const home = codexFixture("auth-cli-error-");
  try {
    const store = new CodexCredentialStore({
      home,
      authFile: join(home, "private/auth.json"),
      repositoryRoots: [],
      context: { kind: "owner-local" },
    });
    const auth = new CodexAuth(
      store,
      { kind: "owner-local" },
      {
        oauth: async () => {
          throw new Error("ACCESS_CANARY REFRESH_CANARY CODE_CANARY");
        },
      },
    );
    const lines: string[] = [];
    const result = await runAuthCommand("login", "openai-codex", {
      auth,
      interactive: true,
      ci: false,
      ui,
      stdout: (s) => lines.push(s),
    });
    expect(result.ok).toBe(false);
    expect(lines.join("\n")).not.toContain("CANARY");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

for (const mode of ["submit", "abort"] as const) {
  test(`hidden input restores initially inactive stdin and exits after ${mode}`, async () => {
    const home = codexFixture("auth-cli-hidden-input-");
    const child = Bun.spawn(
      [process.execPath, new URL("./fixtures/codex-hidden-input.ts", import.meta.url).pathname, home, mode],
      { cwd: home, env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    );
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      if (mode === "submit") {
        child.stdin.write("CODE_CANARY\n");
        await child.stdin.flush();
      }
      // Do not close stdin: an accidental resume must prevent natural CLI exit.
      const exit = await Promise.race([
        child.exited,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error("CLI did not exit with stdin open")), 3000);
        }),
      ]);
      const output = await new Response(child.stdout).text();
      expect(await new Response(child.stderr).text()).toBe("");
      expect(exit).toBe(mode === "submit" ? 0 : 1);
      expect(JSON.parse(output.slice(output.lastIndexOf("\n") + 1))).toEqual({
        ok: mode === "submit",
        initialFlow: null,
        finalFlow: false,
        paused: true,
        rawModes: [true, false],
        dataListeners: 0,
      });
      expect(output).not.toContain("CODE_CANARY");
    } finally {
      clearTimeout(timeout);
      child.kill();
      await child.exited;
      child.stdin.end();
      rmSync(home, { recursive: true, force: true });
    }
  });
}
