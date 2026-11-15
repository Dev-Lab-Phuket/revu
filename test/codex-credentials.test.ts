import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import {
  chmodSync,
  chownSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import { runAuthCommand } from "../src/cli/auth.ts";
import { runDoctor } from "../src/cli/doctor.ts";
import { ConfigSchema } from "../src/config.ts";
import { CodexAuth } from "../src/runner/codex-auth.ts";
import { withCodexAuthLock } from "../src/runner/codex-auth-lock.ts";
import { CodexCredentialStore, validateCodexCredentials } from "../src/runner/codex-credentials.ts";
import { codexFixture } from "./helpers/codex-fixture.ts";

const roots: string[] = [];
const credentials = {
  access: "fake-access",
  refresh: "fake-refresh",
  expires: 123456,
  accountId: "account-1234",
};
function fixture(hook?: (step: string) => void) {
  const home = codexFixture("revu-codex-auth-");
  roots.push(home);
  const path = join(home, "private", "auth.json");
  const store = new CodexCredentialStore(
    { authFile: path, home, repositoryRoots: [], context: { kind: "owner-local" } },
    hook,
  );
  return { home, path, store };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function safeDiagnostic(error: unknown, expected: string): void {
  expect(error).toBeInstanceOf(Error);
  const e = error as Error;
  expect(e.message).toContain(expected);
  const rendered = [String(e), e.stack, JSON.stringify(e), inspect(e, { depth: 10 })].join("\n");
  for (const secret of ["fake-access", "fake-refresh", "fake-secret", "malformed-canary"]) {
    expect(rendered).not.toContain(secret);
  }
}
async function diagnostic(fn: () => unknown, expected: string): Promise<void> {
  let error: unknown;
  try {
    await fn();
  } catch (caught) {
    error = caught;
  }
  safeDiagnostic(error, expected);
}

test("only pre-lock observation accepts a safely opened descriptor unlinked before fstat", async () => {
  for (const allowUnlinked of [false, true]) {
    const { path, store } = fixture();
    await store.write(credentials);
    const inode = fs.lstatSync(path).ino;
    const stat = fs.fstatSync;
    let removed = false;
    const spy = spyOn(fs, "fstatSync").mockImplementation(((...args: Parameters<typeof fs.fstatSync>) => {
      if (!removed && Number(stat(...args).ino) === inode) {
        removed = true;
        fs.unlinkSync(path);
      }
      return stat(...args);
    }) as typeof fs.fstatSync);
    try {
      if (allowUnlinked) expect(store.readSnapshot({ allowUnlinked })?.credentials).toEqual(credentials);
      else expect(() => store.readSnapshot()).toThrow("single-link");
      expect(removed).toBe(true);
      expect(store.read()).toBeNull();
    } finally {
      spy.mockRestore();
    }
  }
});

for (const consumer of ["status", "doctor"])
  for (const race of ["replacement", "logout"])
    test(`${consumer} retries safe unlinked inspection after ${race}`, async () => {
      const { path, store } = fixture();
      await store.write(credentials);
      const replacement = { ...credentials, expires: Date.now() + 600_000, accountId: "replacement-5678" };
      const temporary = `${path}.replacement`;
      fs.writeFileSync(temporary, JSON.stringify(replacement), { mode: 0o600 });
      const inode = fs.lstatSync(path).ino;
      const stat = fs.fstatSync;
      let raced = false;
      const spy = spyOn(fs, "fstatSync").mockImplementation(((...args: Parameters<typeof fs.fstatSync>) => {
        if (!raced && Number(stat(...args).ino) === inode) {
          raced = true;
          if (race === "replacement") fs.renameSync(temporary, path);
          else fs.unlinkSync(path);
        }
        return stat(...args);
      }) as typeof fs.fstatSync);
      const auth = new CodexAuth(
        store,
        { kind: "owner-local" },
        {
          oauth: async () => {
            throw new Error("inspection must not authenticate");
          },
        },
      );
      try {
        if (consumer === "status") {
          const result = await runAuthCommand("status", "openai-codex", { auth, stdout() {} });
          expect(result.ok).toBe(true);
          expect(result.text).toContain(race === "replacement" ? "…5678" : "not logged in");
        } else {
          const result = await runDoctor({
            loadConfig: async () => ConfigSchema.parse({ memory: { provider: "file" } }),
            gh: async () => ({ ok: true, detail: "ok" }),
            runnerCheck: async () => ({ ok: true, detail: "ok" }),
            codexAuthFactory: () => auth,
            codexSdkInspect: async () => ({ version: "0.73.1", oauth: true, providers: ["openai-codex"] }),
          });
          const check = result.checks.find((c) => c.name === "auth:openai-codex");
          expect(check?.status).toBe(race === "replacement" ? "pass" : "warn");
          expect(check?.detail).toContain(race === "replacement" ? "…5678" : "not logged in");
          expect(check?.detail).not.toContain("unsafe");
        }
        expect(raced).toBe(true);
      } finally {
        spy.mockRestore();
      }
    });

test("inspection retries are bounded and never retry unsafe unlinked metadata", async () => {
  for (const unsafe of [false, true]) {
    const { path, store } = fixture();
    await store.write(credentials);
    const stat = fs.fstatSync;
    let attempts = 0;
    const spy = spyOn(fs, "fstatSync").mockImplementation(((...args: Parameters<typeof fs.fstatSync>) => {
      attempts++;
      if (unsafe) fs.chmodSync(path, 0o644);
      fs.unlinkSync(path);
      fs.writeFileSync(path, JSON.stringify(credentials), { mode: 0o600 });
      return stat(...args);
    }) as typeof fs.fstatSync);
    try {
      expect(() => store.read()).toThrow(unsafe ? "0600" : "changed during inspection");
      expect(attempts).toBe(unsafe ? 1 : 3);
    } finally {
      spy.mockRestore();
    }
    expect(store.read()).toEqual(credentials);
  }
});

test("pre-lock observation still refuses hard links and unsafe private metadata", async () => {
  const { path, store } = fixture();
  await store.write(credentials);
  fs.linkSync(path, `${path}.alias`);
  expect(() => store.readSnapshot({ allowUnlinked: true })).toThrow("single-link");
  fs.unlinkSync(`${path}.alias`);
  fs.chmodSync(path, 0o644);
  expect(() => store.readSnapshot({ allowUnlinked: true })).toThrow("0600");
});

test("actual parent fsync failures fail creation and retry syncs existing directory links", async () => {
  const { home, path, store } = fixture();
  const parent = statSync(home);
  const sync = fs.fsyncSync;
  let fail = true;
  let observed = 0;
  const spy = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    const stat = fs.fstatSync(fd);
    if (stat.dev === parent.dev && stat.ino === parent.ino) {
      observed++;
      if (fail) throw new Error("fake-secret");
    }
    sync(fd);
  });
  try {
    await diagnostic(() => store.write(credentials), "directory");
    expect(existsSync(path)).toBe(false);
    expect(existsSync(join(home, "private"))).toBe(true);
    fail = false;
    await store.write(credentials);
    expect(observed).toBeGreaterThanOrEqual(2);
    expect(store.read()).toEqual(credentials);
  } finally {
    spy.mockRestore();
  }
});

test("actual filesystem sync faults preserve valid state, clean artifacts and permit retry", async () => {
  for (const boundary of ["file-sync", "write-directory-sync", "logout-directory-sync"]) {
    const { path, store } = fixture();
    await store.write(credentials);
    let armed = boundary === "file-sync";
    let failed = false;
    const sync = fs.fsyncSync;
    const rename = fs.renameSync;
    const unlink = fs.unlinkSync;
    const s = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      if (armed && !failed && fs.fstatSync(fd).isDirectory() === (boundary !== "file-sync")) {
        failed = true;
        throw new Error("fake-secret fake-access fake-refresh");
      }
      sync(fd);
    });
    const r = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      rename(from, to);
      if (boundary === "write-directory-sync") armed = true;
    });
    const u = spyOn(fs, "unlinkSync").mockImplementation((file) => {
      unlink(file);
      if (boundary === "logout-directory-sync") armed = true;
    });
    try {
      await diagnostic(
        () =>
          boundary === "logout-directory-sync"
            ? store.logout()
            : store.write({ ...credentials, access: "new" }),
        "durably",
      );
      expect(failed).toBe(true);
      expect(store.read()).toEqual(
        boundary === "logout-directory-sync"
          ? null
          : boundary === "file-sync"
            ? credentials
            : { ...credentials, access: "new" },
      );
      expect(readdirSync(join(path, "..")).filter((name) => name.startsWith(".codex-tmp-"))).toEqual([]);
      await store.logout();
      expect(store.read()).toBeNull();
    } finally {
      s.mockRestore();
      r.mockRestore();
      u.mockRestore();
    }
  }
});

test("real file sync precedes rename and real directory sync follows rename and unlink", async () => {
  const { path, store } = fixture();
  await store.write(credentials);
  const events: string[] = [];
  const sync = fs.fsyncSync;
  const rename = fs.renameSync;
  const unlink = fs.unlinkSync;
  const s = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    events.push(fs.fstatSync(fd).isDirectory() ? "directory-sync" : "file-sync");
    sync(fd);
  });
  const r = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    events.push("rename");
    rename(from, to);
  });
  const u = spyOn(fs, "unlinkSync").mockImplementation((file) => {
    events.push("unlink");
    unlink(file);
  });
  try {
    await store.write({ ...credentials, access: "new" });
    const index = events.indexOf("rename");
    expect(index).toBeGreaterThan(0);
    expect(events[index - 1]).toBe("file-sync");
    expect(events[index + 1]).toBe("directory-sync");
    events.length = 0;
    await store.logout();
    const removed = events.indexOf("unlink");
    expect(removed).toBeGreaterThanOrEqual(0);
    expect(events[removed + 1]).toBe("directory-sync");
  } finally {
    s.mockRestore();
    r.mockRestore();
    u.mockRestore();
  }
});

test("private writes, bounded reads and preserved account metadata", async () => {
  const { path, store } = fixture();
  expect(store.read()).toBeNull();
  await store.write(credentials);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(join(path, "..")).mode & 0o777).toBe(0o700);
  expect(store.read()).toEqual(credentials);
  await store.write({ ...credentials, access: "rotated" });
  expect(store.read()?.access).toBe("rotated");
});

test("logout between credential metadata and open reads as logged out", async () => {
  const { path, store } = fixture();
  await store.write(credentials);
  await withCodexAuthLock(store, (locked) => {
    const open = fs.openSync;
    let removed = false;
    const spy = spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      if (args[0] === path && !removed) {
        removed = true;
        locked.logout();
      }
      return open(...args);
    });
    try {
      expect(store.read()).toBeNull();
      expect(removed).toBe(true);
      expect(existsSync(path)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});

test("credential open refuses failures other than missing files", async () => {
  const { path, store } = fixture();
  await store.write(credentials);
  const open = fs.openSync;
  for (const code of ["EACCES", "ELOOP", "EIO"]) {
    const spy = spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      if (args[0] === path) throw Object.assign(new Error("fake-secret"), { code });
      return open(...args);
    });
    try {
      await diagnostic(() => store.read(), "private file access");
    } finally {
      spy.mockRestore();
    }
  }
});

test("schema and size bounds never expose supplied secrets", async () => {
  for (const invalid of [
    null,
    {},
    { ...credentials, access: "" },
    { ...credentials, refresh: 2 },
    { ...credentials, expires: Number.POSITIVE_INFINITY },
    { ...credentials, accountId: 1 },
    { ...credentials, accountId: "" },
  ]) {
    await diagnostic(() => validateCodexCredentials(invalid), "Invalid Codex credentials");
  }
  const { path, store } = fixture();
  await store.write(credentials);
  for (const body of [
    "{malformed-canary fake-access fake-refresh",
    JSON.stringify({ ...credentials, access: "x".repeat(16384) }),
    JSON.stringify({ access: "secret" }),
  ]) {
    writeFileSync(path, body);
    await diagnostic(() => store.read(), "Codex credential");
  }
  expect(validateCodexCredentials({ ...credentials, ignored: "secret" })).toEqual(credentials);
  await expect(store.write({ ...credentials, access: "x".repeat(16384) })).rejects.toThrow("16 KiB");
});

test("temporary recovery refuses unsafe matching artifacts without repairing or following them", async () => {
  for (const kind of ["mode", "symlink", "hardlink"]) {
    const { home, path, store } = fixture();
    await store.write(credentials);
    const lock = statSync(`${path}.lock`);
    const identity = `${lock.dev}:${lock.ino}`;
    const artifact = join(
      home,
      "private",
      `.codex-tmp-${createHash("sha256").update(identity).digest("hex")}-${randomUUID()}`,
    );
    if (kind === "symlink") symlinkSync(path, artifact);
    else {
      writeFileSync(artifact, "fake-access fake-refresh", { mode: 0o600 });
      if (kind === "mode") chmodSync(artifact, 0o644);
      else linkSync(artifact, join(home, "link"));
    }
    await diagnostic(() => store.logout(), "verify ownership");
    expect(fs.lstatSync(artifact)).toBeDefined();
    expect(store.read()).toEqual(credentials);
  }
});

test("unsafe modes, symlinks and hard links are refused without repair", async () => {
  const { home, path, store } = fixture();
  await store.write(credentials);
  chmodSync(path, 0o644);
  expect(() => store.read()).toThrow("0600");
  await expect(store.write(credentials)).rejects.toThrow("0600");
  expect(statSync(path).mode & 0o777).toBe(0o644);
  chmodSync(path, 0o600);
  linkSync(path, join(home, "hardlink"));
  expect(() => store.read()).toThrow("single-link");
  await expect(store.logout()).rejects.toThrow("single-link");
  rmSync(join(home, "hardlink"));
  rmSync(path);
  symlinkSync(join(home, "missing"), path);
  expect(() => store.read()).toThrow("symlink");
  await expect(store.write(credentials)).rejects.toThrow("symlink");
});

test("case aliases cannot overwrite or delete fake Codex/Pi credentials", async () => {
  const { home } = fixture();
  for (const [client, alias] of [
    [".codex", ".CODEX"],
    [".pi", ".Pi"],
    [".config/codex", ".CONFIG/CoDeX"],
    [".config/pi", ".config/PI"],
  ] as const) {
    const original = join(home, client, "auth.json");
    mkdirSync(join(original, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(original, JSON.stringify(credentials), { mode: 0o600 });
    const authFile = join(home, alias, "auth.json");
    const options = { home, authFile, repositoryRoots: [], context: { kind: "owner-local" as const } };
    // On case-insensitive hosts these are the same inode; on other hosts the
    // conservative lexical refusal must still happen before creating the alias.
    if (existsSync(authFile)) expect(statSync(authFile).ino).toBe(statSync(original).ino);
    for (const action of ["write", "logout"] as const) {
      await diagnostic(() => {
        const store = new CodexCredentialStore(options);
        return action === "write" ? store.write({ ...credentials, access: "replacement" }) : store.logout();
      }, "Codex/Pi");
      expect(readFileSync(original, "utf8")).toBe(JSON.stringify(credentials));
      expect(existsSync(`${authFile}.lock`)).toBe(false);
    }
  }
});

test("credential paths reserve mutation lock, SQLite sidecar and temporary namespaces", () => {
  const { home } = fixture();
  const options = { home, repositoryRoots: [], context: { kind: "owner-local" as const } };
  for (const name of [
    "auth.json.lock",
    "auth.json.LOCK",
    "auth.json.lock-journal",
    "auth.json.lock-wal",
    "auth.json.lock-shm",
    ".codex-tmp-arbitrary",
    ".CODEX-TMP-arbitrary",
  ]) {
    for (const authFile of [join(home, "private", name), join(home, "private", name, "auth.json")]) {
      expect(() => new CodexCredentialStore({ ...options, authFile })).toThrow("reserved");
    }
  }
});

test("host context and repository/client paths are refused before file access", () => {
  const { home, path } = fixture();
  const options = { authFile: path, home, repositoryRoots: [], context: { kind: "owner-local" as const } };
  for (const kind of ["hosted", "multi-user", "on-behalf"] as const) {
    expect(() => new CodexCredentialStore({ ...options, context: { kind } })).toThrow("owner-local");
  }
  expect(existsSync(join(home, "private"))).toBe(false);
  for (const authFile of [
    join(home, ".codex", "auth.json"),
    join(home, ".pi", "agent", "auth.json"),
    "relative.json",
  ]) {
    expect(() => new CodexCredentialStore({ ...options, authFile })).toThrow();
  }
  expect(() => new CodexCredentialStore({ ...options, repositoryRoots: [home] })).toThrow("repository");
  expect(() => new CodexCredentialStore({ ...options, repositoryRoots: ["/"] })).toThrow("repository");
  mkdirSync(join(home, "repo"));
  writeFileSync(join(home, "repo", ".git"), "gitdir: fake");
  expect(() =>
    new CodexCredentialStore({ ...options, authFile: join(home, "repo", "auth.json") }).read(),
  ).toThrow("repository");
});

test("production storage reserves the unlocked G1 checker namespace", () => {
  const { home } = fixture();
  for (const relative of [
    ".config/revu/auth/openai-codex.json",
    ".CONFIG/REVU/AUTH/OPENAI-CODEX.JSON",
    ".config/revu/auth/other.json",
  ]) {
    expect(
      () =>
        new CodexCredentialStore({
          home,
          authFile: join(home, relative),
          repositoryRoots: [],
          context: { kind: "owner-local" },
        }),
    ).toThrow("checker");
  }
});

test("subscription bootstrap databases and SQLite sidecars reserve every credential path component", () => {
  const { home, path } = fixture();
  for (const coordinator of [
    ".subscription.lock",
    ...Array.from({ length: 32 }, (_, slot) => `.subscription-slot-${slot}.lock`),
  ])
    for (const sidecar of ["", "-journal", "-wal", "-shm"])
      for (const ancestor of [false, true]) {
        const bootstrap = `${path}${coordinator}.bootstrap.lock${sidecar}`;
        expect(
          () =>
            new CodexCredentialStore({
              home,
              authFile: ancestor ? join(bootstrap.toUpperCase(), "auth.json") : bootstrap,
              repositoryRoots: [],
              context: { kind: "owner-local" },
            }),
        ).toThrow("reserved");
      }
});

test("unsafe ancestors and directory symlinks are not repaired", () => {
  const { home, store } = fixture();
  mkdirSync(join(home, "private"), { mode: 0o755 });
  chmodSync(join(home, "private"), 0o755);
  expect(statSync(join(home, "private")).mode & 0o777).toBe(0o755);
  expect(() => store.read()).toThrow("0700");
  rmSync(join(home, "private"), { recursive: true });
  symlinkSync(home, join(home, "private"));
  expect(() => store.read()).toThrow("symlink");
  rmSync(join(home, "private"));
  chmodSync(home, 0o777);
  expect(() => store.read()).toThrow("writable");
  chmodSync(home, 0o700);
});

test("wrong ownership is refused where the OS permits constructing it", async () => {
  const { path, store } = fixture();
  await store.write(credentials);
  if (process.getuid?.() === 0) {
    chownSync(path, 1, 1);
    expect(() => store.read()).toThrow("owned");
    chownSync(path, 0, 0);
  } else {
    expect(() => chownSync(path, 0, 0)).toThrow();
    expect(store.read()).toEqual(credentials);
  }
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("POSIX ownership required");
  const owner = spyOn(process, "getuid").mockReturnValue(uid + 1);
  try {
    expect(() => store.checkPrivateFile(path)).toThrow("owned by the current user");
  } finally {
    owner.mockRestore();
  }
});

test("atomic fault cleanup leaves old-or-new valid credentials at every boundary", async () => {
  for (const fault of ["write", "file-sync", "rename", "directory-sync"]) {
    let fail = false;
    const { path, store } = fixture((step) => {
      if (fail && step === fault) throw new Error("fake-secret");
    });
    await store.write(credentials);
    fail = true;
    await diagnostic(() => store.write({ ...credentials, access: "new" }), "persist");
    expect(["fake-access", "new"]).toContain(store.read()?.access ?? "");
    expect(readdirSync(join(path, "..")).filter((name) => name.startsWith(".codex-tmp-"))).toEqual([]);
    expect(readFileSync(path, "utf8")).not.toContain("fake-secret");
  }
});

test("logout is durable, idempotent, locked and never creates credentials", async () => {
  const steps: string[] = [];
  const { path, store } = fixture((step) => {
    steps.push(step);
  });
  await store.logout();
  expect(existsSync(path)).toBe(false);
  await store.write(credentials);
  steps.length = 0;
  await store.logout();
  expect(steps).toEqual(["unlink", "directory-sync"]);
  await store.logout();
  expect(existsSync(path)).toBe(false);
});

test("exact byte limit, missing account and no environment/client discovery", async () => {
  const { home, path, store } = fixture();
  mkdirSync(join(home, ".codex"), { mode: 0o700 });
  writeFileSync(join(home, ".codex", "auth.json"), "poison-not-revu", { mode: 0o600 });
  const previous = process.env.OPENAI_API_KEY;
  try {
    process.env.OPENAI_API_KEY = "poison-environment-token";
    expect(store.read()).toBeNull();
    const withoutAccount = { access: "fake", refresh: "fake", expires: 0 };
    await store.write(withoutAccount);
    expect(store.read()).toEqual(withoutAccount);
    const body = JSON.stringify(withoutAccount);
    writeFileSync(path, body + " ".repeat(16384 - Buffer.byteLength(body)));
    expect(store.read()).toEqual(withoutAccount);
    writeFileSync(path, body + " ".repeat(16385 - Buffer.byteLength(body)));
    expect(() => store.read()).toThrow("16 KiB");
  } finally {
    if (previous === undefined) Reflect.deleteProperty(process.env, "OPENAI_API_KEY");
    else process.env.OPENAI_API_KEY = previous;
  }
});

test("restrictive umask cannot commit unreadable replacement credentials", async () => {
  const { path, store } = fixture();
  await store.write(credentials);
  const previous = process.umask(0o777);
  try {
    await diagnostic(() => store.write({ ...credentials, access: "new" }), "persist");
  } finally {
    process.umask(previous);
  }
  expect(store.read()).toEqual(credentials);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(readdirSync(join(path, "..")).filter((name) => name.startsWith(".codex-tmp-"))).toEqual([]);
});

test("logout faults preserve retryable old-or-absent state and fsync missing retry", async () => {
  for (const fault of ["unlink", "directory-sync"]) {
    let fail = false;
    const steps: string[] = [];
    const { path, store } = fixture((step) => {
      steps.push(step);
      if (fail && step === fault) throw new Error("fake-secret");
    });
    await store.write(credentials);
    fail = true;
    await diagnostic(() => store.logout(), "logout durably");
    expect(store.read()).toEqual(fault === "unlink" ? credentials : null);
    fail = false;
    steps.length = 0;
    await store.logout();
    expect(steps).toContain("directory-sync");
    expect(existsSync(path)).toBe(false);
    expect(readdirSync(join(path, "..")).filter((name) => name.startsWith(".codex-tmp-"))).toEqual([]);
  }
});
