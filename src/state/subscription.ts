import type { Database } from "bun:sqlite";
import { performance } from "node:perf_hooks";
import {
  CodexLockBusyError,
  type CodexLockOptions,
  withCodexSubscriptionLock,
} from "../runner/codex-auth-lock.ts";
import type { CodexCredentialStore } from "../runner/codex-credentials.ts";
import { readSubscriptionBarrier, writeSubscriptionBarrier } from "./subscription-barrier.ts";

export interface SubscriptionCooldown {
  classification: "known" | "uncertain";
  /** Epoch milliseconds. Raw backend seconds must be normalized by the transport. */
  resetsAt: number;
}
export class SubscriptionLimitError extends Error {
  constructor(readonly cooldown: SubscriptionCooldown) {
    super(`subscription limit reached; resets at ${new Date(cooldown.resetsAt).toISOString()}`);
  }
}
interface CoordinatorState {
  capacity: number;
  cooldown: SubscriptionCooldown | null;
}
interface SlotLease {
  markExhaustion(
    resetsAt: number,
    remaining: () => CodexLockOptions,
  ): Promise<(published: SubscriptionCooldown) => Promise<void>>;
  release(): Promise<void>;
}
const invalid = () =>
  new Error(
    "Invalid or corrupt subscription coordinator; use stable private auth storage (do not delete active locks)",
  );
function capacity(value: number): void {
  if (!Number.isInteger(value) || value < 1 || value > 32)
    throw new Error("Subscription max_concurrency must be an integer from 1 to 32");
}
function timestamp(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && Number.isFinite(new Date(value).getTime());
}
function checkTables(db: Database, gate: boolean): boolean {
  const tables = db
    .query("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as { name: string }[];
  const names = tables.map((row) => row.name);
  const expected = gate ? ["revu_auth_lock", "subscription_state"] : ["revu_auth_lock"];
  if (
    JSON.stringify(names) !== JSON.stringify(expected) &&
    !(gate && JSON.stringify(names) === JSON.stringify(["revu_auth_lock"]))
  )
    throw invalid();
  const lockColumns = db.query("PRAGMA table_info(revu_auth_lock)").all() as {
    name: string;
    type: string;
    pk: number;
  }[];
  if (
    lockColumns.length !== 1 ||
    lockColumns[0]?.name !== "id" ||
    lockColumns[0]?.type !== "INTEGER" ||
    lockColumns[0]?.pk !== 1
  )
    throw invalid();
  if ((db.query("SELECT count(*) AS n FROM revu_auth_lock").get() as { n: number }).n !== 0) throw invalid();
  if ((db.query("PRAGMA quick_check").get() as { quick_check: string }).quick_check !== "ok") throw invalid();
  return names.includes("subscription_state");
}
function readState(db: Database, initialCapacity: number, newStorage = false): CoordinatorState {
  const exists = checkTables(db, true);
  const version = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  if ((exists && version !== 1) || (!exists && version !== 0)) throw invalid();
  if (!exists) {
    if (!newStorage) throw invalid();
    // Both tables, version and singleton commit in the native gate transaction.
    db.exec(
      "CREATE TABLE subscription_state (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, capacity INTEGER NOT NULL, classification TEXT, resets_at INTEGER); PRAGMA user_version=1",
    );
    db.query("INSERT INTO subscription_state VALUES (1,1,?,NULL,NULL)").run(initialCapacity);
  }
  const columns = db.query("PRAGMA table_info(subscription_state)").all() as { name: string; type: string }[];
  if (
    JSON.stringify(columns.map((c) => [c.name, c.type])) !==
    JSON.stringify([
      ["id", "INTEGER"],
      ["version", "INTEGER"],
      ["capacity", "INTEGER"],
      ["classification", "TEXT"],
      ["resets_at", "INTEGER"],
    ])
  )
    throw invalid();
  const rows = db.query("SELECT * FROM subscription_state").all() as {
    id: number;
    version: number;
    capacity: number;
    classification: unknown;
    resets_at: unknown;
  }[];
  const row = rows[0];
  if (rows.length !== 1 || !row || row.id !== 1 || row.version !== 1) throw invalid();
  try {
    capacity(row.capacity);
  } catch {
    throw invalid();
  }
  if (row.classification === null && row.resets_at === null)
    return { capacity: row.capacity, cooldown: null };
  if (
    (row.classification !== "known" && row.classification !== "uncertain") ||
    typeof row.resets_at !== "number" ||
    !timestamp(row.resets_at)
  )
    throw invalid();
  return {
    capacity: row.capacity,
    cooldown: { classification: row.classification, resetsAt: row.resets_at },
  };
}
/** One fixed backend origin, hence one namespace per canonical auth file. Native locks
 * are never unlinked, reclaimed by PID, or expired. Independent of the run database.
 * Callbacks must await physical worker termination even after cancellation. */
export class SubscriptionCoordinator {
  readonly path: string;
  private readonly active = new Set<SlotLease>();
  constructor(
    private readonly store: CodexCredentialStore,
    readonly maxConcurrency = 2,
  ) {
    capacity(maxConcurrency);
    this.path = `${store.path}.subscription.lock`;
  }
  slotPath(slot: number): string {
    if (!Number.isInteger(slot) || slot < 0 || slot >= 32) throw new Error("Invalid subscription slot");
    return `${this.store.path}.subscription-slot-${slot}.lock`;
  }
  private async pendingExhaustion(options: CodexLockOptions): Promise<SubscriptionCooldown | null> {
    const remaining = lockDeadline(options);
    let pending = await withCodexSubscriptionLock(
      this.store,
      "exhaustion",
      (db) => readState(db, this.maxConcurrency).cooldown,
      remaining(),
      (db) => {
        readState(db, this.maxConcurrency, true);
      },
    );
    // Slot ownership and slot publication use different inodes. A marker commits
    // independently while the native request lease stays held, including on crash.
    // Inspect all slots: a quiescent capacity decrease cannot erase old markers.
    for (let slot = 0; slot < 32; slot++) {
      const barrier = readSubscriptionBarrier(this.store, slot);
      if (barrier !== null && (!pending || barrier >= pending.resetsAt))
        pending = { classification: "uncertain", resetsAt: barrier };
      if (!this.store.checkPrivateFile(this.slotPath(slot).replace(/\.lock$/, "-exhaustion.lock"))) continue;
      const marker = await this.slotExhaustion(
        slot,
        (db) => readState(db, this.maxConcurrency).cooldown,
        remaining(),
      );
      if (marker && (!pending || marker.resetsAt >= pending.resetsAt))
        pending = { classification: "uncertain", resetsAt: marker.resetsAt };
    }
    return pending;
  }
  private slotExhaustion<T>(
    slot: number,
    fn: (db: Database) => T | Promise<T>,
    options: CodexLockOptions,
  ): Promise<T> {
    return withCodexSubscriptionLock(this.store, `slot-${slot}-exhaustion`, fn, options, (db) => {
      readState(db, this.maxConcurrency, true);
    });
  }
  private combineCooldown(
    persisted: SubscriptionCooldown | null,
    pending: SubscriptionCooldown | null,
    now: number,
  ): SubscriptionCooldown | null {
    // The independent write-ahead marker remains uncertain until the gate covers its reset.
    if (pending && pending.resetsAt > now) {
      if (pending.classification === "uncertain" || !persisted || persisted.resetsAt < pending.resetsAt)
        return {
          classification: "uncertain",
          resetsAt: Math.max(pending.resetsAt, persisted?.resetsAt ?? 0),
        };
    }
    return persisted && persisted.resetsAt > now ? persisted : null;
  }
  async cooldown(now = Date.now(), options: CodexLockOptions = {}): Promise<SubscriptionCooldown | null> {
    if (!timestamp(now)) throw new Error("Invalid subscription observation timestamp");
    const remaining = lockDeadline(options);
    return withCodexSubscriptionLock(
      this.store,
      "gate",
      async (db) => {
        const state = readState(db, this.maxConcurrency);
        let pendingReset = 0;
        for (let i = 0; i < state.capacity; i++) {
          try {
            const probe = await this.slot(i, now);
            await probe.release();
          } catch (error) {
            if (error instanceof SubscriptionLimitError) {
              pendingReset = Math.max(pendingReset, error.cooldown.resetsAt);
            } else if (!(error instanceof CodexLockBusyError)) throw error;
          }
        }
        return this.combineCooldown(
          this.combineCooldown(state.cooldown, await this.pendingExhaustion(remaining()), now),
          pendingReset ? { classification: "uncertain", resetsAt: pendingReset } : null,
          now,
        );
      },
      remaining(),
      (db) => {
        readState(db, this.maxConcurrency, true);
      },
    );
  }
  async observeExhaustion(
    classification: SubscriptionCooldown["classification"],
    reset?: number,
    now = Date.now(),
    options: CodexLockOptions = {},
  ): Promise<void> {
    if (!timestamp(now) || (classification !== "known" && classification !== "uncertain"))
      throw new Error("Invalid subscription exhaustion observation");
    const resetsAt = typeof reset === "number" && timestamp(reset) && reset > now ? reset : now + 30 * 60_000;
    if (!timestamp(resetsAt)) throw new Error("Invalid subscription reset timestamp");
    const remaining = lockDeadline(options);
    // Publish independently of the long-held slot transaction. Try every marker,
    // but a failed marker must never skip the independent global publication.
    const leases = [...this.active];
    const markers = await Promise.allSettled(
      leases.map((lease) => lease.markExhaustion(resetsAt, remaining)),
    );
    const clearMarkers = markers.flatMap((marker) => (marker.status === "fulfilled" ? [marker.value] : []));
    // Publish outside the admission gate first. Contention or a failed gate write cannot
    // erase this durable fail-closed marker when the request lease is released.
    await withCodexSubscriptionLock(
      this.store,
      "exhaustion",
      (db) => {
        const previous = readState(db, this.maxConcurrency).cooldown;
        db.query("UPDATE subscription_state SET classification=?, resets_at=? WHERE id=1").run(
          classification === "uncertain" ||
            (previous?.classification === "uncertain" && previous.resetsAt > now)
            ? "uncertain"
            : "known",
          Math.max(previous?.resetsAt ?? 0, resetsAt),
        );
      },
      remaining(),
      (db) => {
        readState(db, this.maxConcurrency, true);
      },
    );
    const published = await withCodexSubscriptionLock(
      this.store,
      "gate",
      (db): SubscriptionCooldown => {
        const previous = readState(db, this.maxConcurrency).cooldown;
        const uncertain =
          classification === "uncertain" ||
          (previous?.classification === "uncertain" && previous.resetsAt > now);
        const cooldown: SubscriptionCooldown = {
          classification: uncertain ? "uncertain" : "known",
          resetsAt: Math.max(previous?.resetsAt ?? 0, resetsAt),
        };
        db.query("UPDATE subscription_state SET classification=?, resets_at=? WHERE id=1").run(
          cooldown.classification,
          cooldown.resetsAt,
        );
        return cooldown;
      },
      remaining(),
      (db) => {
        readState(db, this.maxConcurrency, true);
      },
    );
    // Only retire write-ahead uncertainty after the gate transaction durably commits.
    // A concurrent longer reset or uncertain observation not covered by this commit
    // must survive; failure to retire also leaves admissions safely blocked.
    await withCodexSubscriptionLock(
      this.store,
      "exhaustion",
      (db) => {
        const pending = readState(db, this.maxConcurrency).cooldown;
        if (
          pending &&
          pending.resetsAt <= published.resetsAt &&
          (pending.classification === "known" || published.classification === "uncertain")
        )
          db.exec("UPDATE subscription_state SET classification=NULL, resets_at=NULL WHERE id=1");
      },
      remaining(),
    );
    await Promise.all(clearMarkers.map((clear) => clear(published)));
  }
  private async slot(slot: number, now = Date.now()): Promise<SlotLease> {
    let unlock!: () => void;
    const released = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    let entered!: (lease: SlotLease) => void;
    let refused!: (error: unknown) => void;
    const ready = new Promise<SlotLease>((resolve, reject) => {
      entered = resolve;
      refused = reject;
    });
    const done = withCodexSubscriptionLock(
      this.store,
      slot,
      async (db) => {
        // Upgrade legacy lock-only slots under their native ownership.
        const state = readState(db, this.maxConcurrency, true);
        if (state.cooldown && state.cooldown.resetsAt > now) throw new SubscriptionLimitError(state.cooldown);
        const barrier = readSubscriptionBarrier(this.store, slot);
        if (barrier !== null && barrier > now)
          throw new SubscriptionLimitError({ classification: "uncertain", resetsAt: barrier });
        const marker = await this.slotExhaustion(slot, (db) => readState(db, this.maxConcurrency).cooldown, {
          timeoutMs: 0,
        });
        if (marker && marker.resetsAt > now) throw new SubscriptionLimitError(marker);
        let observation = 0;
        entered({
          markExhaustion: async (resetsAt, remaining) => {
            const current = ++observation;
            // Keep the native lease while publishing an atomic fsynced snapshot.
            // The owned transaction alone is NOT durable on death/failed COMMIT.
            // This separate inode needs no contended SQLite publication lock.
            const previous = readState(db, this.maxConcurrency).cooldown;
            db.query("UPDATE subscription_state SET classification='uncertain', resets_at=? WHERE id=1").run(
              Math.max(previous?.resetsAt ?? 0, resetsAt),
            );
            writeSubscriptionBarrier(
              this.store,
              slot,
              Math.max(readSubscriptionBarrier(this.store, slot) ?? 0, previous?.resetsAt ?? 0, resetsAt),
            );
            let marked = false;
            try {
              await this.slotExhaustion(
                slot,
                (marker) => {
                  const previous = readState(marker, this.maxConcurrency).cooldown;
                  marker
                    .query("UPDATE subscription_state SET classification='uncertain', resets_at=? WHERE id=1")
                    .run(Math.max(previous?.resetsAt ?? 0, resetsAt));
                },
                remaining(),
              );
              marked = true;
            } catch {
              // The fsynced snapshot survives rollback/death of this native lease.
              // Still attempt global publication before retiring any uncertainty.
            }
            return async (published) => {
              const barrier = readSubscriptionBarrier(this.store, slot);
              if (current === observation && barrier !== null && barrier <= published.resetsAt)
                writeSubscriptionBarrier(this.store, slot, null);
              const owned = readState(db, this.maxConcurrency).cooldown;
              if (current === observation && owned && owned.resetsAt <= published.resetsAt)
                db.exec("UPDATE subscription_state SET classification=NULL, resets_at=NULL WHERE id=1");
              if (!marked) return;
              await this.slotExhaustion(
                slot,
                (marker) => {
                  const pending = readState(marker, this.maxConcurrency).cooldown;
                  if (current === observation && pending && pending.resetsAt <= published.resetsAt)
                    marker.exec(
                      "UPDATE subscription_state SET classification=NULL, resets_at=NULL WHERE id=1",
                    );
                },
                remaining(),
              );
            };
          },
          release: async () => {
            unlock();
            await done;
          },
        });
        await released;
      },
      { timeoutMs: 0 },
      (db) => {
        readState(db, this.maxConcurrency, true);
      },
    );
    void done.catch(refused);
    return ready;
  }
  async withRequest<T>(request: () => T | Promise<T>, options: CodexLockOptions = {}): Promise<T> {
    const timeout = options.timeoutMs ?? 60_000;
    if (!Number.isFinite(timeout) || timeout < 0) throw new Error("Invalid subscription admission timeout");
    const deadline = performance.now() + timeout;
    let lease: SlotLease | undefined;
    do {
      if (options.signal?.aborted) throw new Error("Subscription admission aborted");
      const remaining = Math.max(0, deadline - performance.now());
      let candidate: SlotLease | undefined;
      try {
        lease = await withCodexSubscriptionLock(
          this.store,
          "gate",
          async (db) => {
            const state = readState(db, this.maxConcurrency);
            const cooldown = this.combineCooldown(
              state.cooldown,
              await this.pendingExhaustion({
                ...options,
                timeoutMs: Math.max(0, deadline - performance.now()),
              }),
              Date.now(),
            );
            if (cooldown) throw new SubscriptionLimitError(cooldown);
            if (state.capacity !== this.maxConcurrency) {
              const probes: SlotLease[] = [];
              try {
                for (let i = 0; i < state.capacity; i++) {
                  try {
                    probes.push(await this.slot(i));
                  } catch (error) {
                    if (error instanceof CodexLockBusyError)
                      throw new Error(
                        "Subscription max_concurrency change requires quiescence; active requests hold slots",
                      );
                    throw error;
                  }
                }
                db.query("UPDATE subscription_state SET capacity=? WHERE id=1").run(this.maxConcurrency);
              } finally {
                await Promise.all(probes.map((probe) => probe.release()));
              }
            }
            const available: SlotLease[] = [];
            try {
              // Validate every currently available slot, not only the first free one.
              // Busy slots are never opened in this process (POSIX close hazards).
              for (let i = 0; i < this.maxConcurrency; i++) {
                try {
                  available.push(await this.slot(i));
                } catch (error) {
                  if (!(error instanceof CodexLockBusyError)) throw error;
                }
              }
              candidate = available.shift();
              return candidate;
            } finally {
              await Promise.all(available.map((slot) => slot.release()));
            }
          },
          { ...options, timeoutMs: remaining },
          (db) => {
            readState(db, this.maxConcurrency, true);
          },
        );
      } catch (error) {
        await candidate?.release();
        throw error;
      }
      if (lease) break;
      if (performance.now() >= deadline)
        throw new CodexLockBusyError("Timed out waiting for subscription request slot");
      await admissionWait(Math.min(25, deadline - performance.now()), options.signal);
    } while (!lease);
    try {
      if (options.signal?.aborted) throw new Error("Subscription admission aborted");
      if (timeout !== 0 && performance.now() >= deadline)
        throw new CodexLockBusyError("Timed out waiting for subscription request slot");
      // Independent exhaustion publication does not need the admission gate.
      // Revalidate after acquiring capacity, at the last awaited boundary before
      // dispatch. Any refusal still releases the candidate in the finally below.
      const cooldown = await this.cooldown(Date.now(), {
        ...options,
        timeoutMs: Math.max(0, deadline - performance.now()),
      });
      if (cooldown) throw new SubscriptionLimitError(cooldown);
      if (options.signal?.aborted) throw new Error("Subscription admission aborted");
      if (timeout !== 0 && performance.now() >= deadline)
        throw new CodexLockBusyError("Timed out waiting for subscription request slot");
      this.active.add(lease);
      return await request();
    } finally {
      this.active.delete(lease);
      await lease.release();
    }
  }
}
function lockDeadline(options: CodexLockOptions): () => CodexLockOptions {
  const timeout = options.timeoutMs ?? 60_000;
  if (!Number.isFinite(timeout) || timeout < 0) throw new Error("Invalid subscription lock timeout");
  const deadline = performance.now() + timeout;
  return () => ({ ...options, timeoutMs: Math.max(0, deadline - performance.now()) });
}
function admissionWait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = () => {
      signal?.removeEventListener("abort", cancel);
      resolve();
    };
    const cancel = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      reject(new Error("Subscription admission aborted"));
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}
