import { afterEach, setSystemTime } from "bun:test";
import type { WebhookClock } from "../../../src/webhook/worker.ts";

// StateDb timestamps use Date, while worker scheduling uses this injected clock.
afterEach(() => setSystemTime());

/** Deterministic timers and persistence timestamps, including async lane callbacks. */
export class VirtualWebhookClock implements WebhookClock {
  private time = Date.parse("2026-10-01T00:00:00.000Z");
  private sequence = 0;
  private timers = new Map<number, { at: number; callback: () => void }>();
  constructor() {
    setSystemTime(this.time);
  }
  now = () => this.time;
  setTimeout = (callback: () => void, ms: number): number => {
    const id = ++this.sequence;
    this.timers.set(id, { at: this.time + ms, callback });
    return id;
  };
  clearTimeout = (handle: unknown) => {
    this.timers.delete(handle as number);
  };
  get pending() {
    return this.timers.size;
  }
  async flush() {
    for (let i = 0; i < 30; i++) await Promise.resolve();
  }
  async advance(ms: number) {
    const target = this.time + ms;
    await this.flush();
    let steps = 0;
    for (;;) {
      const next = [...this.timers]
        .filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!next) break;
      if (++steps > 10_000) throw new Error("virtual timer spin");
      this.time = next[1].at;
      setSystemTime(this.time);
      this.timers.delete(next[0]);
      next[1].callback();
      await this.flush();
    }
    this.time = target;
    setSystemTime(this.time);
    await this.flush();
  }
}

export function controlledWork<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
export function abortableWork(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((_, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
  );
}
