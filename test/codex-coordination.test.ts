import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigSchema } from "../src/config.ts";
import { withCodexSubscriptionLock } from "../src/runner/codex-auth-lock.ts";
import { CodexCredentialStore } from "../src/runner/codex-credentials.ts";
import { codexCoordinator, preflightCodexModels } from "../src/runner/codex-route.ts";
import { SubscriptionCoordinator } from "../src/state/subscription.ts";
import { codexFixture } from "./helpers/codex-fixture.ts";

const roots: string[] = [];
function fixture(capacity = 2) {
  const home = codexFixture("revu-subscription-");
  roots.push(home);
  const store = new CodexCredentialStore({
    home,
    authFile: join(home, "private", "auth.json"),
    repositoryRoots: [],
    context: { kind: "owner-local" },
  });
  return { home, store, coordinator: new SubscriptionCoordinator(store, capacity) };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
test("exhaustion remains visible while the request slot is held after publication failure", async () => {
  const { coordinator, store } = fixture(2);
  await coordinator.cooldown();
  const reset = Date.now() + 60000;
  await coordinator.withRequest(async () => {
    const original = Database.prototype.query;
    const fault = spyOn(Database.prototype, "query").mockImplementation(function (
      this: Database,
      sql: string,
    ) {
      if (sql.includes("SET classification=?, resets_at=?")) throw new Error("offline publication failure");
      return original.call(this, sql);
    } as typeof original);
    try {
      await expect(coordinator.observeExhaustion("known", reset)).rejects.toThrow();
    } finally {
      fault.mockRestore();
    }
    const observer = new SubscriptionCoordinator(store, 2);
    expect(await observer.cooldown()).toEqual({ classification: "uncertain", resetsAt: reset });
    let calls = 0;
    await expect(
      observer.withRequest(() => {
        calls++;
      }),
    ).rejects.toThrow("subscription limit reached");
    expect(calls).toBe(0);
  });
});

test("shorter successful publication cannot retire an older unconfirmed slot reset", async () => {
  const { coordinator, store } = fixture(1);
  const reset = Date.now() + 120000;
  await coordinator.withRequest(async () => {
    const original = Database.prototype.query;
    const fault = spyOn(Database.prototype, "query").mockImplementation(function (
      this: Database,
      sql: string,
    ) {
      if (sql.includes("SET classification=?, resets_at=?")) throw new Error("offline publication failure");
      return original.call(this, sql);
    } as typeof original);
    try {
      await expect(coordinator.observeExhaustion("known", reset)).rejects.toThrow();
    } finally {
      fault.mockRestore();
    }
    await coordinator.observeExhaustion("known", reset - 60000);
    expect(await new SubscriptionCoordinator(store, 1).cooldown()).toEqual({
      classification: "uncertain",
      resetsAt: reset,
    });
  });
});

test("failed slot-marker writes cannot skip independent durable cooldown publication", async () => {
  const { coordinator, store } = fixture(2);
  const reset = Date.now() + 60000;
  await coordinator.withRequest(async () => {
    const original = Database.prototype.query;
    const fault = spyOn(Database.prototype, "query").mockImplementation(function (
      this: Database,
      sql: string,
    ) {
      if (sql.includes("SET classification='uncertain'")) throw new Error("offline slot marker failure");
      return original.call(this, sql);
    } as typeof original);
    try {
      await coordinator.observeExhaustion("known", reset);
    } finally {
      fault.mockRestore();
    }
    expect(await new SubscriptionCoordinator(store, 2).cooldown()).toEqual({
      classification: "known",
      resetsAt: reset,
    });
  });
  let calls = 0;
  await expect(
    new SubscriptionCoordinator(store, 2).withRequest(() => {
      calls++;
    }),
  ).rejects.toThrow("subscription limit reached");
  expect(calls).toBe(0);
});

test("private coordinator persists only capacity and safe cooldown metadata across aliases and logout/login", async () => {
  const { store, coordinator } = fixture();
  const now = Date.now();
  expect(await coordinator.cooldown(now)).toBeNull();
  await coordinator.observeExhaustion("known", now + 3600000, now);
  const alias = new SubscriptionCoordinator(store, 2);
  expect(await alias.cooldown(now)).toEqual({ classification: "known", resetsAt: now + 3600000 });
  await store.write({ access: "fake-access-secret", refresh: "fake-refresh-secret", expires: now });
  await store.logout();
  await store.write({ access: "new-fake-secret", refresh: "new-refresh-secret", expires: now });
  expect(await alias.cooldown(now)).toEqual({ classification: "known", resetsAt: now + 3600000 });
  expect(statSync(coordinator.path).mode & 0o777).toBe(0o600);
  const bytes = readFileSync(coordinator.path).toString();
  expect(bytes).not.toContain("secret");
  expect(bytes).not.toContain(store.path);
  expect(await alias.cooldown(now + 3600001)).toBeNull();
});
test("successful exhaustion publication retires pending markers so authoritative reset resumes admission", async () => {
  for (const classification of ["known", "uncertain"] as const) {
    const { coordinator, store } = fixture(1);
    const reset = Date.now() + 60000;
    await coordinator.withRequest(() => coordinator.observeExhaustion(classification, reset));
    expect(await coordinator.cooldown()).toEqual({ classification, resetsAt: reset });
    const pending = new Database(`${store.path}.subscription-exhaustion.lock`);
    try {
      expect(pending.query("SELECT classification, resets_at FROM subscription_state").get()).toEqual({
        classification: null,
        resets_at: null,
      });
    } finally {
      pending.close();
    }
    const gate = new Database(coordinator.path);
    try {
      gate.query("UPDATE subscription_state SET resets_at=?").run(Date.now() - 1);
    } finally {
      gate.close();
    }
    expect(await coordinator.cooldown()).toBeNull();
    let dispatches = 0;
    await new SubscriptionCoordinator(store, 1).withRequest(() => {
      dispatches++;
    });
    expect(dispatches).toBe(1);
  }
});

test("publication cleanup preserves an unconfirmed concurrent uncertain observation", async () => {
  for (const laterReset of [false, true]) {
    const { coordinator, store } = fixture(1);
    await coordinator.cooldown();
    const reset = Date.now() + 60000;
    const uncertainReset = reset + (laterReset ? 60000 : 0);
    let enter!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const gate = withCodexSubscriptionLock(store, "gate", async () => {
      enter();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    await ready;
    const waitForMarker = async (classification: string, resetsAt: number) => {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const marker = await withCodexSubscriptionLock(store, "exhaustion", (db) =>
          db.query("SELECT classification, resets_at FROM subscription_state").get(),
        );
        if (JSON.stringify(marker) === JSON.stringify({ classification, resets_at: resetsAt })) return;
        await Bun.sleep(5);
      }
      throw new Error("pending marker was not published");
    };
    const publication = coordinator.observeExhaustion("known", reset);
    void publication.catch(() => {});
    let releaseMarker: (() => void) | undefined;
    let marker: Promise<void> | undefined;
    try {
      await waitForMarker("known", reset);
      let enterMarker!: () => void;
      const markerReady = new Promise<void>((resolve) => {
        enterMarker = resolve;
      });
      // Model an independent publisher that durably records uncertainty but never
      // commits it to the gate. Keep its native lock across admission-gate release.
      marker = withCodexSubscriptionLock(store, "exhaustion", async (db) => {
        db.query("UPDATE subscription_state SET classification='uncertain', resets_at=? WHERE id=1").run(
          uncertainReset,
        );
        enterMarker();
        await new Promise<void>((resolve) => {
          releaseMarker = resolve;
        });
      });
      await markerReady;
      release();
      await gate;
    } finally {
      release();
      releaseMarker?.();
      await gate;
      await marker;
    }
    await publication;
    expect(await coordinator.cooldown()).toEqual({ classification: "uncertain", resetsAt: uncertainReset });
    let dispatches = 0;
    await expect(
      coordinator.withRequest(() => {
        dispatches++;
      }),
    ).rejects.toThrow("subscription limit reached");
    expect(dispatches).toBe(0);
  }
});

test("endpoint aliases and lexical/case aliases share authoritative state without touching run DBs", async () => {
  const { home, store, coordinator } = fixture();
  const now = Date.now();
  await coordinator.observeExhaustion("known", now + 60000);
  const c = ConfigSchema.parse({
    engine: {
      direct: {
        endpoints: {
          first: { transport: "openai-codex", auth_file: store.path },
          alias: { transport: "openai-codex", auth_file: join(store.path, "..", "auth.json") },
          api: { transport: "openai-compatible", base_url: "http://127.0.0.1:1234" },
        },
        models: { "sub/first": "first", "sub/alias": "alias", "**": "api" },
      },
    },
  });
  await expect(preflightCodexModels(c, ["sub/first"], { kind: "owner-local" })).rejects.toThrow(
    "subscription limit reached",
  );
  await expect(preflightCodexModels(c, ["sub/alias"], { kind: "owner-local" })).rejects.toThrow(
    "subscription limit reached",
  );
  await preflightCodexModels(c, ["api/only"], { kind: "owner-local" });
  const caseStore = new CodexCredentialStore({
    home,
    authFile: store.path.replace("auth.json", "AUTH.JSON"),
    repositoryRoots: [],
    context: { kind: "owner-local" },
  });
  const caseCoordinator = new SubscriptionCoordinator(caseStore);
  if (existsSync(caseCoordinator.path))
    expect(await caseCoordinator.cooldown(now)).toEqual({ classification: "known", resetsAt: now + 60000 });
  else expect(await caseCoordinator.cooldown(now)).toBeNull();
  const endpoint = c.engine.direct?.endpoints.alias;
  if (endpoint?.transport !== "openai-codex") throw new Error("missing fixture endpoint");
  expect(await codexCoordinator(endpoint, c, { kind: "owner-local" }).cooldown(now)).toEqual({
    classification: "known",
    resetsAt: now + 60000,
  });
});

test("invalid or absent future resets default to thirty minutes; observations never shorten cooldown", async () => {
  for (const reset of [undefined, Number.NaN, Number.POSITIVE_INFINITY, -1, Date.now() - 1, 1e20]) {
    const { coordinator } = fixture();
    const now = Date.now();
    await coordinator.observeExhaustion("uncertain", reset, now);
    expect(await coordinator.cooldown(now)).toEqual({ classification: "uncertain", resetsAt: now + 1800000 });
    await coordinator.observeExhaustion("known", now + 1000, now);
    expect(await coordinator.cooldown(now)).toEqual({ classification: "uncertain", resetsAt: now + 1800000 });
  }
});
test("runtime admission rechecks cooldown before callback; waiting cancellation dispatches nothing", async () => {
  const { coordinator } = fixture(1);
  let finish!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>((r) => {
    entered = r;
  });
  const first = coordinator.withRequest(async () => {
    entered();
    await new Promise<void>((r) => {
      finish = r;
    });
  });
  await ready;
  let calls = 0;
  const controller = new AbortController();
  const waiter = coordinator.withRequest(
    () => {
      calls++;
    },
    { signal: controller.signal },
  );
  try {
    controller.abort();
    await expect(waiter).rejects.toThrow("aborted");
    expect(calls).toBe(0);
    await coordinator.observeExhaustion("known", Date.now() + 60000);
  } finally {
    controller.abort();
    finish();
    await Promise.allSettled([first, waiter]);
  }
  await expect(
    coordinator.withRequest(() => {
      calls++;
    }),
  ).rejects.toThrow("subscription limit reached; resets at");
  expect(calls).toBe(0);
});
test("queued admission observes exhaustion while a physical request drains after abort", async () => {
  const { coordinator } = fixture(1);
  const controller = new AbortController();
  let finish!: () => void;
  let enter!: () => void;
  const ready = new Promise<void>((r) => {
    enter = r;
  });
  const holder = coordinator.withRequest(
    async () => {
      enter();
      await new Promise<void>((r) => {
        finish = r;
      });
    },
    { signal: controller.signal },
  );
  await ready;
  let dispatched = false;
  const waiting = new AbortController();
  const waiter = coordinator.withRequest(
    () => {
      dispatched = true;
    },
    { timeoutMs: 1000, signal: waiting.signal },
  );
  void waiter.catch(() => {});
  try {
    controller.abort();
    await expect(coordinator.withRequest(() => {}, { timeoutMs: 30 })).rejects.toThrow("Timed out");
    await coordinator.observeExhaustion("known", Date.now() + 60000);
    await expect(waiter).rejects.toThrow("subscription limit reached");
    expect(dispatched).toBe(false);
  } finally {
    waiting.abort();
    finish();
    await Promise.allSettled([holder, waiter]);
  }
});

test("capacity changes require quiescence even for increases", async () => {
  const { store, coordinator } = fixture(1);
  let finish!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>((r) => {
    entered = r;
  });
  const hold = coordinator.withRequest(async () => {
    entered();
    await new Promise<void>((r) => {
      finish = r;
    });
  });
  await ready;
  const changed = new SubscriptionCoordinator(store, 2);
  try {
    await expect(changed.withRequest(() => {})).rejects.toThrow("max_concurrency");
  } finally {
    finish();
    await hold;
  }
  await changed.withRequest(() => {});
});
test("a corrupt secondary slot cannot hide behind an available first slot", async () => {
  const { coordinator } = fixture(2);
  await coordinator.withRequest(() => {});
  writeFileSync(coordinator.slotPath(1), "corrupt-secondary", { mode: 0o600 });
  await expect(coordinator.withRequest(() => {})).rejects.toThrow();
});

test("truncated or uninitialized existing coordinators reject preflight and admission without dispatch", async () => {
  for (const contents of ["empty", "lock-only"] as const) {
    const { store, coordinator } = fixture();
    await coordinator.observeExhaustion("known", Date.now() + 60000);
    writeFileSync(coordinator.path, "");
    if (contents === "lock-only") {
      const db = new Database(coordinator.path);
      db.exec("CREATE TABLE revu_auth_lock (id INTEGER PRIMARY KEY)");
      db.close();
    }
    const config = ConfigSchema.parse({
      engine: {
        direct: {
          endpoints: { sub: { transport: "openai-codex", auth_file: store.path } },
          models: { "**": "sub" },
        },
      },
    });
    const before = readFileSync(coordinator.path);
    await expect(preflightCodexModels(config, ["sub/model"], { kind: "owner-local" })).rejects.toThrow(
      /coordinator|lock database/,
    );
    let dispatches = 0;
    await expect(
      coordinator.withRequest(() => {
        dispatches++;
      }),
    ).rejects.toThrow(/coordinator|lock database/);
    expect(dispatches).toBe(0);
    expect(readFileSync(coordinator.path)).toEqual(before);
  }
});

test("missing state tables and unsupported schema versions cannot silently clear exhaustion", async () => {
  for (const sql of [
    "DROP TABLE subscription_state",
    "PRAGMA user_version=2",
    "DELETE FROM subscription_state",
    "UPDATE subscription_state SET classification='secret-invalid'",
    "UPDATE subscription_state SET resets_at=-1",
  ]) {
    const { coordinator } = fixture();
    await coordinator.observeExhaustion("known", Date.now() + 60000);
    const db = new Database(coordinator.path);
    db.exec(sql);
    db.close();
    await expect(coordinator.cooldown()).rejects.toThrow("coordinator");
  }
});

test("unsafe/corrupt coordinator and slot sidecars fail closed without repairing", async () => {
  for (const target of ["gate", "slot"])
    for (const failure of ["mode", "corrupt", "schema", "wal", "empty"]) {
      const { coordinator } = fixture(1);
      await coordinator.withRequest(() => {});
      const path = target === "gate" ? coordinator.path : coordinator.slotPath(0);
      if (failure === "empty") writeFileSync(path, "");
      else if (failure === "mode") chmodSync(path, 0o644);
      else if (failure === "corrupt") writeFileSync(path, "fake-secret-corrupt");
      else if (failure === "schema") {
        const db = new Database(path);
        db.exec("CREATE TABLE unexpected (secret TEXT)");
        db.close();
      } else writeFileSync(`${path}-wal`, "fake-secret", { mode: 0o600 });
      const snapshot = () =>
        ["", "-journal", "-wal", "-shm"].map((suffix) => {
          const file = path + suffix;
          return existsSync(file)
            ? { suffix, bytes: readFileSync(file), mode: statSync(file).mode }
            : { suffix };
        });
      const before = snapshot();
      let dispatches = 0;
      await expect(
        coordinator.withRequest(() => {
          dispatches++;
        }),
      ).rejects.toThrow(/storage requires mode 0600|private|corrupt|coordinator|WAL|lock database/);
      expect(dispatches).toBe(0);
      expect(snapshot()).toEqual(before);
    }
});
