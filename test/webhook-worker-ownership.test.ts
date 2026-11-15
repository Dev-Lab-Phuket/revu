import { expect, test } from "bun:test";
import { webhookClaimFence } from "../src/webhook/lifecycle.ts";
import { type WebhookWorkContext, WebhookWorkerRefusal, startWebhookWorker } from "../src/webhook/worker.ts";
import { controlledWork } from "./helpers/webhook-worker/clock.ts";
import { webhookWorkerFixture } from "./helpers/webhook-worker/fixture.ts";

for (const detection of ["owns", "heartbeat"] as const) {
  test(`replacement aborts active execution and maintenance via ${detection}`, async () => {
    const f = await webhookWorkerFixture();
    const execution = controlledWork();
    const maintenance = controlledWork();
    const contexts: WebhookWorkContext[] = [];
    const aborted: string[] = [];
    const worker = startWebhookWorker({
      state: f.state,
      clock: f.clock,
      owner: "a",
      async acknowledge(row, ctx) {
        f.state.transitionWebhookDelivery({
          ...webhookClaimFence(row),
          delivery_id: row.delivery_id,
          owner: ctx.owner,
          status: "queued",
          now: new Date(f.clock.now()).toISOString(),
        });
      },
      async execute(_row, ctx) {
        contexts.push(ctx);
        ctx.signal.addEventListener("abort", () => aborted.push("execution"), { once: true });
        await execution.promise;
      },
      async maintain(ctx) {
        contexts.push(ctx);
        ctx.signal.addEventListener("abort", () => aborted.push("maintenance"), { once: true });
        await maintenance.promise;
      },
    });
    try {
      f.delivery("1");
      worker.notify();
      await f.clock.advance(60_000);
      expect(contexts).toHaveLength(2);
      expect(contexts.every((ctx) => ctx.owns() && !ctx.signal.aborted)).toBe(true);
      expect(
        f.state.acquireServiceLease({
          name: "webhook-worker",
          owner: "b",
          now: new Date(f.clock.now() + 600_000).toISOString(),
        }),
      ).toBe(true);
      if (detection === "heartbeat") await f.clock.advance(60_000);
      expect(contexts[0]?.owns()).toBe(false);
      expect(contexts.every((ctx) => !ctx.owns() && ctx.signal.aborted)).toBe(true);
      expect(aborted.sort()).toEqual(["execution", "maintenance"]);
      expect(worker.ownershipLost).toBe(true);
      expect(f.clock.pending).toBe(0);
      let stopped = false;
      const stopping = worker.stop().then(() => {
        stopped = true;
      });
      await f.clock.flush();
      expect(stopped).toBe(false);
      execution.resolve();
      await f.clock.flush();
      expect(stopped).toBe(false);
      maintenance.resolve();
      await stopping;
      expect(f.state.ownsWebhookWorker("b")).toBe(true);
      worker.notify();
      await f.clock.advance(60_000);
      expect(f.clock.pending).toBe(0);
      expect(contexts).toHaveLength(2);
    } finally {
      execution.resolve();
      maintenance.resolve();
      await worker.stop();
      await f.close();
    }
  });
}

for (const check of ["ownsWebhookWorker", "renewServiceLease"] as const) {
  test(`${check} exception aborts active work and cannot revive ownership`, async () => {
    const f = await webhookWorkerFixture();
    const pending = controlledWork();
    let context: WebhookWorkContext | undefined;
    const worker = startWebhookWorker({
      state: f.state,
      clock: f.clock,
      owner: "a",
      acknowledge: async (_row, ctx) => {
        context = ctx;
        await pending.promise;
      },
      execute: async () => {},
      maintain: async () => {},
    });
    const original = f.state[check].bind(f.state);
    try {
      f.delivery("1");
      worker.notify();
      await f.clock.advance(0);
      Object.assign(f.state, {
        [check]: () => {
          throw new Error("busy");
        },
      });
      if (check === "ownsWebhookWorker") expect(() => context?.owns()).not.toThrow();
      else await expect(f.clock.advance(60_000)).resolves.toBeUndefined();
      Object.assign(f.state, { [check]: original });
      expect(worker.ownershipLost).toBe(true);
      expect(context?.signal.aborted).toBe(true);
      expect(context?.owns()).toBe(false);
      expect(f.clock.pending).toBe(0);
    } finally {
      Object.assign(f.state, { [check]: original });
      pending.resolve();
      await worker.stop();
      await f.close();
    }
  });
}

test("renewal errors immediately lose ownership without escaping the heartbeat", async () => {
  const f = await webhookWorkerFixture();
  let failures = 0;
  const state = new Proxy(f.state, {
    get(target, property) {
      if (property === "renewServiceLease")
        return () => {
          failures++;
          throw new Error("busy");
        };
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const worker = startWebhookWorker({
    state,
    clock: f.clock,
    owner: "a",
    acknowledge: async () => {},
    execute: async () => {},
    maintain: async () => {},
  });
  try {
    await expect(f.clock.advance(60_000)).resolves.toBeUndefined();
    expect(failures).toBe(1);
    expect(worker.ownershipLost).toBe(true);
    expect(f.clock.pending).toBe(0);
  } finally {
    await worker.stop();
    await f.close();
  }
});

test("competing startup refuses before recovery; replacement fences former owner and stops timers", async () => {
  const f = await webhookWorkerFixture();
  let recovery = 0;
  const state = new Proxy(f.state, {
    get(target, property) {
      if (property === "recoverWebhookDeliveries")
        return (input: { owner: string; now: string }) => {
          recovery++;
          return target.recoverWebhookDeliveries(input);
        };
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const callbacks = { async acknowledge() {}, async execute() {}, async maintain() {} };
  const worker = startWebhookWorker({ state, clock: f.clock, owner: "a", ...callbacks });
  try {
    expect(recovery).toBe(1);
    expect(() => startWebhookWorker({ state, clock: f.clock, owner: "b", ...callbacks })).toThrow(
      WebhookWorkerRefusal,
    );
    expect(recovery).toBe(1);
    // Competing process observes a ten-minute stale lease (without ticking old process).
    expect(
      state.acquireServiceLease({
        name: "webhook-worker",
        owner: "b",
        now: new Date(f.clock.now() + 600_000).toISOString(),
      }),
    ).toBe(true);
    expect(state.renewServiceLease({ name: "webhook-worker", owner: "a" })).toBe(false);
    expect(state.releaseServiceLease({ name: "webhook-worker", owner: "a" })).toBe(false);
    await f.clock.advance(60_000);
    expect(worker.ownershipLost).toBe(true);
    expect(f.clock.pending).toBe(0);
    await worker.stop();
    expect(state.ownsWebhookWorker("b")).toBe(true);
  } finally {
    await worker.stop();
    await f.close();
  }
});
