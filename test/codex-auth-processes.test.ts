import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { atomicAuth, authPath } from "../scripts/check-openai-codex/auth.ts";
import { createDefaultCodexAuth } from "../src/cli/auth.ts";
import { CodexAuth } from "../src/runner/codex-auth.ts";
import { CodexCredentialStore } from "../src/runner/codex-credentials.ts";
import { codexFixture } from "./helpers/codex-fixture.ts";

const roots: string[] = [];
const children: ReturnType<typeof Bun.spawn>[] = [];
function fixture() {
  const home = codexFixture("revu-codex-processes-");
  roots.push(home);
  const authFile = join(home, "private", "auth.json");
  const store = new CodexCredentialStore({
    home,
    authFile,
    repositoryRoots: [],
    context: { kind: "owner-local" },
  });
  return { home, authFile, store };
}
function child(home: string, path: string, action: string) {
  const proc = Bun.spawn(
    [process.execPath, join(import.meta.dir, "fixtures", "codex-auth-child.ts"), home, path, action],
    { cwd: home, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );
  children.push(proc);
  return proc;
}
async function marker(home: string, name: string) {
  const until = Date.now() + 5000;
  while (!existsSync(join(home, name))) {
    if (Date.now() > until) throw new Error(`missing barrier: ${name}`);
    await Bun.sleep(10);
  }
}
function release(home: string, name: string) {
  writeFileSync(join(home, name), "release", { mode: 0o600 });
}
function lines(home: string, name: string) {
  return existsSync(join(home, name)) ? readFileSync(join(home, name), "utf8").trim().split("\n") : [];
}
async function cleanup() {
  try {
    await Promise.all(
      children.splice(0).map(async (proc) => {
        if (proc.exitCode !== null) {
          await proc.exited;
          return;
        }
        proc.kill("SIGTERM");
        const exited = await Promise.race([proc.exited.then(() => true), Bun.sleep(200).then(() => false)]);
        if (!exited) proc.kill("SIGKILL");
        await proc.exited;
      }),
    );
  } finally {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  }
}
afterEach(cleanup);
for (const mutation of ["logout", "login"] as const)
  test(`pending G1 checker refresh cannot overwrite G2 ${mutation}`, async () => {
    const { home } = fixture();
    await atomicAuth(
      authPath(home),
      { access: "checker-old", refresh: "checker-old-refresh", expires: 1 },
      home,
    );
    const store = new CodexCredentialStore({
      home,
      authFile: join(home, ".config/revu/auth-owner/openai-codex.json"),
      repositoryRoots: [],
      context: { kind: "owner-local" },
    });
    await store.write({ access: "production-old", refresh: "production-refresh", expires: 1 });
    const checker = Bun.spawn(
      [process.execPath, join(import.meta.dir, "fixtures/codex-checker-refresh.ts"), home],
      { cwd: home, stdout: "pipe", stderr: "pipe" },
    );
    children.push(checker);
    await marker(home, "checker-ready");
    if (mutation === "logout") await createDefaultCodexAuth({ home }).logout();
    else
      await new CodexAuth(
        store,
        { kind: "owner-local" },
        { oauth: async () => ({ access: "new-login", refresh: "new-refresh", expires: 900000 }) },
      ).login({
        interactive: true,
        authorize() {},
        async readCode() {
          return "fake";
        },
      });
    release(home, "checker-release");
    expect(await checker.exited).toBe(0);
    expect(store.read()?.access ?? null).toBe(mutation === "logout" ? null : "new-login");
    expect(createDefaultCodexAuth({ home }).status()).toEqual(
      mutation === "login" ? { loggedIn: true, expires: 900000 } : { loggedIn: false },
    );
    expect(JSON.parse(readFileSync(authPath(home), "utf8")).access).toBe("checker-rotated");
  });

for (const action of ["ordered-login", "ignore-term"])
  test(`failure cleanup reaps child at an unreleased barrier: ${action}`, async () => {
    const { home, authFile } = fixture();
    const proc = child(home, authFile, action);
    await marker(home, "mutation-held");
    const until = Date.now() + 2000;
    await cleanup();
    expect(Date.now()).toBeLessThan(until);
    expect(proc.exitCode !== null || proc.signalCode !== null).toBe(true);
    expect(proc.signalCode).toBe(action === "ignore-term" ? "SIGKILL" : null);
    expect(existsSync(home)).toBe(false);
  });
test("pre-lock open/fstat replacement reuses the winning generation without another refresh", async () => {
  const { home, authFile, store } = fixture();
  await store.write({ access: "old", refresh: "old-refresh", expires: 300000 });
  const winner = child(home, authFile, "early-one");
  await marker(home, "ready-one");
  release(home, "start");
  await marker(home, "worker-started");
  const contender = child(home, authFile, "early-race-two");
  await marker(home, "snapshot-opened");
  release(home, "worker-release");
  expect(await winner.exited).toBe(0);
  release(home, "snapshot-release");
  expect(await contender.exited).toBe(0);
  expect(lines(home, "refreshes")).toHaveLength(1);
  expect(lines(home, "commits")).toHaveLength(1);
  expect(readFileSync(join(home, "result-two"), "utf8")).toBe(readFileSync(join(home, "result-one"), "utf8"));
});
for (const mode of ["early", "reactive"])
  test(`actual processes refresh ${mode} generation once`, async () => {
    const { home, authFile, store } = fixture();
    await store.write({ access: "old", refresh: "old-refresh", expires: mode === "early" ? 300000 : 600000 });
    const first = child(home, authFile, `${mode}-one`);
    const second = child(home, authFile, `${mode}-two`);
    await marker(home, "ready-one");
    await marker(home, "ready-two");
    release(home, "start");
    await marker(home, "worker-started");
    await marker(home, `attempt-${mode}-one`);
    await marker(home, `attempt-${mode}-two`);
    expect(lines(home, "refreshes")).toHaveLength(1);
    release(home, "worker-release");
    expect(await first.exited).toBe(0);
    expect(await second.exited).toBe(0);
    expect(lines(home, "refreshes")).toHaveLength(1);
    expect(lines(home, "commits")).toHaveLength(1);
    expect(readFileSync(join(home, "result-one"), "utf8")).toBe(
      readFileSync(join(home, "result-two"), "utf8"),
    );
    expect(store.read()).toEqual({
      access: "winner",
      refresh: "winner-refresh",
      expires: 900000,
      accountId: "winner-account",
    });
  });
test("queued reactive acquisition re-reads a newer login or logout without SDK work", async () => {
  for (const action of ["logout", "login"]) {
    const { home, authFile, store } = fixture();
    await store.write({ access: "old", refresh: "old-refresh", expires: 600000 });
    const waiter = child(home, authFile, "reactive-one");
    await marker(home, "ready-one");
    const mutation = child(home, authFile, `ordered-${action}`);
    await marker(home, "mutation-held");
    release(home, "start");
    await marker(home, "attempt-reactive-one");
    expect(waiter.exitCode).toBeNull();
    release(home, "mutation-release");
    expect(await mutation.exited).toBe(0);
    expect(await waiter.exited).toBe(action === "logout" ? 2 : 0);
    expect(lines(home, "refreshes")).toHaveLength(0);
    expect(store.read()?.access ?? null).toBe(action === "logout" ? null : "new-login");
  }
});
test("refresh holding the lock cannot overwrite a subsequent login", async () => {
  const { home, authFile, store } = fixture();
  await store.write({ access: "old", refresh: "old-refresh", expires: 300000 });
  const refresh = child(home, authFile, "early-one");
  await marker(home, "ready-one");
  release(home, "start");
  await marker(home, "worker-started");
  const login = child(home, authFile, "ordered-login");
  await marker(home, "attempt-ordered-login");
  expect(existsSync(join(home, "mutation-held"))).toBe(false);
  release(home, "worker-release");
  expect(await refresh.exited).toBe(0);
  await marker(home, "mutation-held");
  release(home, "mutation-release");
  expect(await login.exited).toBe(0);
  expect(store.read()?.access).toBe("new-login");
  expect(lines(home, "refreshes")).toHaveLength(1);
  expect(lines(home, "commits")).toHaveLength(1);
});
test("cancelled worker is awaited and late results cannot resurrect a queued logout", async () => {
  const { home, authFile, store } = fixture();
  await store.write({ access: "old", refresh: "old-refresh", expires: 300000 });
  const refresh = child(home, authFile, "early-one");
  await marker(home, "ready-one");
  release(home, "start");
  await marker(home, "worker-started");
  const logout = child(home, authFile, "logout");
  await marker(home, "attempt-logout");
  refresh.kill("SIGTERM");
  expect(await refresh.exited).toBe(2);
  expect(await logout.exited).toBe(0);
  release(home, "worker-release");
  await Bun.sleep(100);
  expect(store.read()).toBeNull();
  expect(lines(home, "commits")).toHaveLength(0);
  expect(existsSync(join(home, "worker-late-result"))).toBe(false);
});
for (const step of ["write", "file-sync", "rename", "directory-sync"])
  test(`abort at ${step} drains atomic commit before another process mutates`, async () => {
    const { home, authFile, store } = fixture();
    await store.write({ access: "old", refresh: "old-refresh", expires: 300000 });
    const refresh = child(home, authFile, `commit-${step}`);
    await marker(home, "ready-one");
    release(home, "start");
    await marker(home, "worker-started");
    release(home, "worker-release");
    await marker(home, "commit-held");
    const logout = child(home, authFile, "logout");
    await marker(home, "attempt-logout");
    expect(logout.exitCode).toBeNull();
    expect(readdirSync(join(home, "private")).filter((name) => name.startsWith(".codex-tmp-")).length).toBe(
      step === "directory-sync" ? 0 : 1,
    );
    release(home, "commit-release");
    expect(await refresh.exited).toBe(2);
    expect(await logout.exited).toBe(0);
    expect(store.read()).toBeNull();
    expect(lines(home, "commits")).toHaveLength(1);
    expect(readdirSync(join(home, "private")).filter((name) => name.startsWith(".codex-tmp-"))).toEqual([]);
  });
