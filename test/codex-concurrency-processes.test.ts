import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { withCodexSubscriptionLock } from "../src/runner/codex-auth-lock.ts";
import { CodexCredentialStore } from "../src/runner/codex-credentials.ts";
import { SubscriptionCoordinator } from "../src/state/subscription.ts";
import { codexFixture } from "./helpers/codex-fixture.ts";

const roots: string[] = [];
const children: ReturnType<typeof Bun.spawn>[] = [];
function fixture() {
  const home = codexFixture("revu-sub-process-");
  roots.push(home);
  return { home, path: join(home, "private", "auth.json") };
}
function child(
  f: ReturnType<typeof fixture>,
  capacity: number,
  publication?:
    | "blocked"
    | "before"
    | "after"
    | "exhaustion"
    | "pending"
    | "double-exhaustion"
    | "publication-death"
    | "commit-exhaustion"
    | "commit-error",
) {
  const process = Bun.spawn(
    [
      globalThis.process.execPath,
      join(import.meta.dir, "fixtures", "codex-request-child.ts"),
      f.home,
      f.path,
      String(capacity),
      ...(publication ? [publication] : []),
    ],
    {
      cwd: f.home,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...globalThis.process.env, REVU_STATE_PATH: join(f.home, `run-db-${children.length}.sqlite`) },
    },
  );
  children.push(process);
  const lines: string[] = [];
  const waiters: ((line: string) => void)[] = [];
  void (async () => {
    let buffer = "";
    const decoder = new TextDecoder();
    for await (const chunk of process.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      let end = buffer.indexOf("\n");
      while (end >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        const waiter = waiters.shift();
        if (waiter) waiter(line);
        else lines.push(line);
        end = buffer.indexOf("\n");
      }
    }
  })();
  return {
    process,
    lines,
    next: () =>
      new Promise<string>((resolve) => {
        const line = lines.shift();
        if (line !== undefined) resolve(line);
        else waiters.push(resolve);
      }),
    release: () => {
      process.stdin.write("release\n");
    },
  };
}
afterEach(async () => {
  for (const proc of children.splice(0)) {
    proc.kill("SIGCONT");
    proc.kill("SIGKILL");
    await proc.exited;
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("request child admits sandbox fixtures but refuses a writable credential ancestor", async () => {
  const f = fixture();
  const safe = child(f, 2);
  expect(await safe.next()).toBe("waiting");
  expect(await safe.next()).toBe("admitted");
  safe.release();
  expect(await safe.next()).toBe("released");
  expect(await safe.process.exited).toBe(0);

  // This real fixture ancestor is never part of the sticky host-ancestor view.
  chmodSync(f.home, 0o777);
  try {
    const unsafe = child(f, 2);
    expect(await unsafe.next()).toBe("waiting");
    expect(await unsafe.next()).toBe(
      "Codex auth ancestor is group/world writable; remove unsafe write access or choose a private path",
    );
    expect(await unsafe.process.exited).toBe(2);
  } finally {
    chmodSync(f.home, 0o700);
  }
}, 15000);
test("failed publication is visible beside a live slot and survives its process death", async () => {
  const f = fixture();
  const holder = child(f, 2, "exhaustion");
  expect(await holder.next()).toBe("waiting");
  expect(await holder.next()).toBe("admitted");
  const observation = await holder.next();
  expect(observation).toMatch(/^exhaustion \d+$/);
  const reset = Number(observation.slice("exhaustion ".length));
  const store = new CodexCredentialStore({
    home: f.home,
    authFile: f.path,
    repositoryRoots: [],
    context: { kind: "owner-local" },
  });
  const coordinator = new SubscriptionCoordinator(store, 2);
  expect(await coordinator.cooldown()).toEqual({ classification: "uncertain", resetsAt: reset });
  const peer = child(f, 2);
  expect(await peer.next()).toBe("waiting");
  expect(await peer.next()).toBe(`subscription limit reached; resets at ${new Date(reset).toISOString()}`);
  expect(await peer.process.exited).toBe(2);
  holder.process.kill("SIGKILL");
  await holder.process.exited;
  expect(await coordinator.cooldown()).toEqual({ classification: "uncertain", resetsAt: reset });
  const afterCrash = child(f, 2);
  expect(await afterCrash.next()).toBe("waiting");
  expect(await afterCrash.next()).toBe(
    `subscription limit reached; resets at ${new Date(reset).toISOString()}`,
  );
  expect(await afterCrash.process.exited).toBe(2);
}, 15000);

for (const boundary of ["before", "after"] as const)
  for (const death of [false, true]) {
    test(`concurrent startup survives ${death ? "dead" : "suspended"} publisher ${boundary} publication`, async () => {
      const f = fixture();
      const publisher = child(f, 2, boundary);
      expect(await publisher.next()).toBe("waiting");
      expect(await publisher.next()).toBe("publication");
      const peer = child(f, 2);
      expect(await peer.next()).toBe("waiting");
      await Bun.sleep(100);
      if (boundary === "before") expect(peer.lines).toEqual([]);
      if (death) {
        publisher.process.kill("SIGKILL");
        await publisher.process.exited;
      } else publisher.process.kill("SIGCONT");
      expect(await peer.next()).toBe("admitted");
      if (!death) {
        expect(await publisher.next()).toBe("admitted");
        publisher.release();
        expect(await publisher.process.exited).toBe(0);
      }
      peer.release();
      expect(await peer.process.exited).toBe(0);
      const later = child(f, 2);
      await later.next();
      expect(await later.next()).toBe("admitted");
      later.release();
      expect(await later.process.exited).toBe(0);
    }, 15000);
  }
for (const mutation of ["login", "logout"] as const)
  test(`${mutation} cannot replace a suspended initializer's bootstrap inode`, async () => {
    const f = fixture();
    const publisher = child(f, 2, "before");
    expect(await publisher.next()).toBe("waiting");
    expect(await publisher.next()).toBe("publication");
    // Discover the actual bootstrap pathname, so the pre-fix unreserved name
    // fails this regression instead of merely checking the intended new spelling.
    const directory = join(f.path, "..");
    const name = readdirSync(directory).find(
      (entry) => entry.includes(".bootstrap") && !entry.endsWith("-journal"),
    );
    if (!name) throw new Error("missing bootstrap fixture");
    const bootstrap = join(directory, name);
    const before = statSync(bootstrap);
    const bytes = readFileSync(bootstrap);
    await expect(
      (async () => {
        const overlapping = new CodexCredentialStore({
          home: f.home,
          authFile: bootstrap,
          repositoryRoots: [],
          context: { kind: "owner-local" },
        });
        if (mutation === "login")
          await overlapping.write({ access: "fake-access", refresh: "fake-refresh", expires: 123456 });
        else await overlapping.logout();
      })(),
    ).rejects.toThrow("reserved");
    expect(statSync(bootstrap).ino).toBe(before.ino);
    expect(statSync(bootstrap).dev).toBe(before.dev);
    expect(readFileSync(bootstrap)).toEqual(bytes);
    expect(name).toBe("auth.json.subscription.lock.bootstrap.lock");
    const peer = child(f, 2);
    expect(await peer.next()).toBe("waiting");
    await Bun.sleep(100);
    expect(peer.lines).toEqual([]);
    publisher.process.kill("SIGCONT");
    expect(await publisher.next()).toBe("admitted");
    expect(await peer.next()).toBe("admitted");
    const store = new CodexCredentialStore({
      home: f.home,
      authFile: f.path,
      repositoryRoots: [],
      context: { kind: "owner-local" },
    });
    const reset = Date.now() + 3600000;
    await new SubscriptionCoordinator(store).observeExhaustion("known", reset);
    publisher.release();
    peer.release();
    expect(await publisher.process.exited).toBe(0);
    expect(await peer.process.exited).toBe(0);
    const later = child(f, 2);
    expect(await later.next()).toBe("waiting");
    expect(await later.next()).toBe(`subscription limit reached; resets at ${new Date(reset).toISOString()}`);
    expect(await later.process.exited).toBe(2);
  }, 15000);

for (const failure of ["contention", "persistence", "marker_contention"] as const)
  test(`failed exhaustion publication blocks peer admissions after ${failure}`, async () => {
    const f = fixture();
    const store = new CodexCredentialStore({
      home: f.home,
      authFile: f.path,
      repositoryRoots: [],
      context: { kind: "owner-local" },
    });
    const coordinator = new SubscriptionCoordinator(store, 1);
    await coordinator.cooldown();
    const reset = Date.now() + 3600000;
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    await coordinator.withRequest(async () => {
      const gate = withCodexSubscriptionLock(
        store,
        failure === "marker_contention" ? "exhaustion" : "gate",
        async (db) => {
          if (failure === "persistence")
            db.exec(
              "CREATE TRIGGER fail_publication BEFORE UPDATE ON subscription_state BEGIN SELECT RAISE(FAIL, 'offline persistence failure'); END",
            );
          entered();
          if (failure !== "persistence")
            await new Promise<void>((resolve) => {
              release = resolve;
            });
        },
      );
      await ready;
      if (failure === "persistence") await gate;
      try {
        await expect(
          coordinator.observeExhaustion("known", reset, Date.now(), { timeoutMs: 30 }),
        ).rejects.toThrow();
      } finally {
        if (failure !== "persistence") {
          release();
          await gate;
        } else
          await withCodexSubscriptionLock(store, "gate", (db) => {
            db.exec("DROP TRIGGER fail_publication");
          });
      }
    });
    const peer = child(f, 1);
    expect(await peer.next()).toBe("waiting");
    expect(await peer.next()).toBe(`subscription limit reached; resets at ${new Date(reset).toISOString()}`);
    expect(await peer.process.exited).toBe(2);
    expect(await coordinator.cooldown()).toMatchObject({ classification: "uncertain", resetsAt: reset });
    expect(await coordinator.cooldown(reset + 1)).toBeNull();
  }, 15000);

test("admission rechecks an independent process marker published after capacity acquisition", async () => {
  const f = fixture();
  const store = new CodexCredentialStore({
    home: f.home,
    authFile: f.path,
    repositoryRoots: [],
    context: { kind: "owner-local" },
  });
  const coordinator = new SubscriptionCoordinator(store, 2);
  await coordinator.cooldown();
  const publisher = child(f, 2, "pending");
  expect(await publisher.next()).toBe("waiting");
  const slots = coordinator as unknown as { slot(slot: number): Promise<{ release(): Promise<void> }> };
  const original = slots.slot.bind(coordinator);
  let reset = 0;
  const hook = spyOn(slots, "slot").mockImplementation(async (slot) => {
    const lease = await original(slot);
    if (!reset) {
      publisher.release();
      const line = await publisher.next();
      reset = Number(line.slice("exhaustion ".length));
      expect(reset).toBeGreaterThan(Date.now());
      expect(await publisher.process.exited).toBe(0);
    }
    return lease;
  });
  let dispatched = false;
  try {
    await expect(
      coordinator.withRequest(() => {
        dispatched = true;
      }),
    ).rejects.toThrow("subscription limit reached");
  } finally {
    hook.mockRestore();
  }
  expect(dispatched).toBe(false);
  // Refusal must release every acquired slot, not strand the candidate.
  await withCodexSubscriptionLock(store, 0, () => {}, { timeoutMs: 0 });
  await withCodexSubscriptionLock(store, 1, () => {}, { timeoutMs: 0 });
}, 15000);

test("both independent publications time out but the owned slot durably refuses fresh processes", async () => {
  const f = fixture();
  const store = new CodexCredentialStore({
    home: f.home,
    authFile: f.path,
    repositoryRoots: [],
    context: { kind: "owner-local" },
  });
  const coordinator = new SubscriptionCoordinator(store, 2);
  await coordinator.cooldown();
  const reset = Date.now() + 3600000;
  await coordinator.withRequest(async () => {
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    let count = 0;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const holds = (["slot-0-exhaustion", "exhaustion"] as const).map((name) =>
      withCodexSubscriptionLock(store, name, async () => {
        if (++count === 2) entered();
        await barrier;
      }),
    );
    await ready;
    try {
      await expect(
        coordinator.observeExhaustion("known", reset, Date.now(), { timeoutMs: 30 }),
      ).rejects.toThrow();
    } finally {
      release();
      await Promise.all(holds);
    }
  });
  const peer = child(f, 2);
  expect(await peer.next()).toBe("waiting");
  const line = await peer.next();
  if (line === "admitted") peer.release();
  expect(line).toBe(`subscription limit reached; resets at ${new Date(reset).toISOString()}`);
  expect(await peer.process.exited).toBe(2);
  expect(await coordinator.cooldown()).toEqual({ classification: "uncertain", resetsAt: reset });
  expect(await coordinator.cooldown(reset + 1)).toBeNull();
}, 15000);

for (const failure of [
  "double-exhaustion",
  "publication-death",
  "commit-exhaustion",
  "commit-error",
] as const)
  test(`both publication failures survive ${failure}`, async () => {
    const f = fixture();
    const store = new CodexCredentialStore({
      home: f.home,
      authFile: f.path,
      repositoryRoots: [],
      context: { kind: "owner-local" },
    });
    const coordinator = new SubscriptionCoordinator(store, 2);
    await coordinator.cooldown();
    const owner = child(f, 2, failure);
    expect(await owner.next()).toBe("waiting");
    expect(await owner.next()).toBe("admitted");
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    let count = 0;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const holds = (["slot-0-exhaustion", "exhaustion"] as const).map((name) =>
      withCodexSubscriptionLock(store, name, async () => {
        if (++count === 2) entered();
        await barrier;
      }),
    );
    await ready;
    let reader: Database | undefined;
    try {
      owner.release();
      const observation = await owner.next();
      expect(observation).toMatch(/^exhaustion [0-9]+$/);
      const reset = Number(observation.slice("exhaustion ".length));
      if (failure === "double-exhaustion" || failure === "publication-death") {
        // Kill before the owned slot can commit. Both independent SQLite
        // publications are still held by the parent.
        owner.process.kill("SIGKILL");
        await owner.process.exited;
      } else {
        if (failure === "commit-exhaustion") {
          reader = new Database(coordinator.slotPath(0), { readonly: true });
          reader.exec("BEGIN; SELECT * FROM subscription_state");
        }
        owner.process.stdin.write(`abort${String.fromCharCode(10)}`);
        // The child advances only its monotonic clock after a real SQLITE_BUSY
        // COMMIT, exercising the 60-second retry deadline without a minute sleep.
        if (failure === "commit-exhaustion") expect(await owner.next()).toBe("commit-expired");
        expect(await owner.next()).toContain("Cannot release Codex auth lock durably");
        expect(await owner.process.exited).toBe(2);
      }
      reader?.close();
      reader = undefined;
      release();
      await Promise.all(holds);
      const fresh = child(f, 2);
      expect(await fresh.next()).toBe("waiting");
      const line = await fresh.next();
      if (line === "admitted") fresh.release();
      expect(line).toBe(`subscription limit reached; resets at ${new Date(reset).toISOString()}`);
      expect(await fresh.process.exited).toBe(2);
      expect(await coordinator.cooldown()).toEqual({ classification: "uncertain", resetsAt: reset });
      expect(await coordinator.cooldown(reset + 1)).toBeNull();
    } finally {
      reader?.close();
      release();
      await Promise.all(holds);
    }
  }, 15000);

test("durable exhaustion survives fresh processes and credential logout/login", async () => {
  const f = fixture();
  const store = new CodexCredentialStore({
    home: f.home,
    authFile: f.path,
    repositoryRoots: [],
    context: { kind: "owner-local" },
  });
  const reset = Date.now() + 3600000;
  await new SubscriptionCoordinator(store).observeExhaustion("uncertain", reset);
  for (const mutation of ["none", "logout", "login"]) {
    if (mutation === "logout") await store.logout();
    if (mutation === "login")
      await store.write({ access: "fake-access", refresh: "fake-refresh", expires: Date.now() + 3600000 });
    const process = child(f, 2);
    expect(await process.next()).toBe("waiting");
    expect(await process.next()).toBe(
      `subscription limit reached; resets at ${new Date(reset).toISOString()}`,
    );
    expect(await process.process.exited).toBe(2);
  }
}, 15000);

test("blocked acknowledgment cannot be emitted when a physical slot is available", async () => {
  const probe = child(fixture(), 1, "blocked");
  expect(await probe.next()).toBe("waiting");
  expect(await probe.next()).toBe("unexpected-probe-admission");
  expect(await probe.next()).toBe("capacity probe dispatched while holders were active");
  expect(await probe.process.exited).toBe(2);
}, 15000);

test("overlapping independent processes and run DB paths share the physical cap", async () => {
  const f = fixture();
  const a = child(f, 2);
  const b = child(f, 2);
  expect(await a.next()).toBe("waiting");
  expect(await b.next()).toBe("waiting");
  expect(await a.next()).toBe("admitted");
  expect(await b.next()).toBe("admitted");
  const c = child(f, 2, "blocked");
  expect(await c.next()).toBe("waiting");
  expect(await c.next()).toBe("blocked");
  a.release();
  expect(await a.process.exited).toBe(0);
  expect(await c.next()).toBe("admitted");
  b.release();
  c.release();
  expect(await b.process.exited).toBe(0);
  expect(await c.process.exited).toBe(0);
}, 15000);
test("crash releases a native slot but a suspended holder never expires", async () => {
  const f = fixture();
  const holder = child(f, 1);
  expect(await holder.next()).toBe("waiting");
  expect(await holder.next()).toBe("admitted");
  holder.process.kill("SIGSTOP");
  const waiter = child(f, 1, "blocked");
  expect(await waiter.next()).toBe("waiting");
  expect(await waiter.next()).toBe("blocked");
  holder.process.kill("SIGKILL");
  await holder.process.exited;
  expect(await waiter.next()).toBe("admitted");
  waiter.release();
  expect(await waiter.process.exited).toBe(0);
}, 15000);
test("cancelled process wait consumes no slot or physical request", async () => {
  const f = fixture();
  const holder = child(f, 1);
  await holder.next();
  expect(await holder.next()).toBe("admitted");
  const waiter = child(f, 1, "blocked");
  expect(await waiter.next()).toBe("waiting");
  expect(await waiter.next()).toBe("blocked");
  waiter.process.stdin.write("abort\n");
  expect(await waiter.next()).toContain("aborted");
  expect(await waiter.process.exited).toBe(2);
  holder.release();
  expect(await holder.process.exited).toBe(0);
  const next = child(f, 1);
  await next.next();
  expect(await next.next()).toBe("admitted");
  next.release();
  expect(await next.process.exited).toBe(0);
}, 15000);
test("simultaneous quiescent capacity changes have one winner and no overlapping conflicting admissions", async () => {
  const f = fixture();
  const initial = child(f, 1);
  await initial.next();
  await initial.next();
  initial.release();
  await initial.process.exited;
  const a = child(f, 2);
  const b = child(f, 3);
  await a.next();
  await b.next();
  const [left, right] = await Promise.all([a.next(), b.next()]);
  expect([left, right].filter((line) => line === "admitted")).toHaveLength(1);
  expect([left, right].filter((line) => line.includes("max_concurrency"))).toHaveLength(1);
  const winner = left === "admitted" ? a : b;
  const loser = winner === a ? b : a;
  expect(await loser.process.exited).toBe(2);
  winner.release();
  expect(await winner.process.exited).toBe(0);
}, 15000);

test("capacity changes contend under the gate and never admit beside old holders", async () => {
  const f = fixture();
  const old = child(f, 1);
  await old.next();
  expect(await old.next()).toBe("admitted");
  const challengers = [child(f, 2), child(f, 3)];
  for (const c of challengers) {
    await c.next();
    expect(await c.next()).toContain("max_concurrency");
    expect(await c.process.exited).toBe(2);
  }
  old.release();
  expect(await old.process.exited).toBe(0);
  const changed = child(f, 2);
  await changed.next();
  expect(await changed.next()).toBe("admitted");
  const conflicting = child(f, 1);
  await conflicting.next();
  expect(await conflicting.next()).toContain("max_concurrency");
  expect(await conflicting.process.exited).toBe(2);
  const peer = child(f, 2);
  await peer.next();
  expect(await peer.next()).toBe("admitted");
  const extra = child(f, 2, "blocked");
  expect(await extra.next()).toBe("waiting");
  expect(await extra.next()).toBe("blocked");
  changed.release();
  expect(await changed.process.exited).toBe(0);
  expect(await extra.next()).toBe("admitted");
  peer.release();
  extra.release();
  await peer.process.exited;
  await extra.process.exited;
}, 15000);
