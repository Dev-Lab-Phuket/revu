import { expect, spyOn, test } from "bun:test";
import { webhookClaimFence } from "../src/webhook/lifecycle.ts";
import { type WebhookWorkContext, startWebhookWorker } from "../src/webhook/worker.ts";
import { controlledWork } from "./helpers/webhook-worker/clock.ts";
import { webhookWorkerFixture } from "./helpers/webhook-worker/fixture.ts";

for (const failure of ["callback", "ownership", "settlement"] as const) {
  test(`heartbeat retries stranded acknowledgement after transient ${failure} failure`, async () => {
    const f = await webhookWorkerFixture();
    let calls = 0;
    const worker = startWebhookWorker({
      state: f.state,
      clock: f.clock,
      owner: "worker",
      async acknowledge(row, ctx) {
        calls++;
        if (calls === 1) {
          if (failure === "ownership") {
            const owns = spyOn(f.state, "ownsWebhookWorker").mockImplementationOnce(() => {
              throw new Error("DB busy");
            });
            expect(ctx.owns()).toBe(false);
            owns.mockRestore();
            return;
          }
          if (failure === "settlement")
            spyOn(f.state, "settleWebhookCallback").mockImplementationOnce(() => {
              throw new Error("DB busy");
            });
          throw new Error("recordWebhookHead DB busy");
        }
        f.state.transitionWebhookDelivery({
          ...webhookClaimFence(row),
          delivery_id: row.delivery_id,
          owner: ctx.owner,
          status: "superseded",
          now: new Date(f.clock.now()).toISOString(),
        });
      },
      execute: async () => {},
      maintain: async () => {},
    });
    try {
      f.delivery("1");
      worker.notify();
      await f.clock.advance(0);
      expect(f.state.getPrCommand({ repo: "owner/repo", pr: 1, comment_id: "1" })).toBeNull();
      if (failure === "ownership") {
        expect(worker.ownershipLost).toBe(true);
        expect(f.clock.pending).toBe(0);
        await worker.stop();
        expect(f.state.getWebhookDelivery("1")?.status).toBe("deferred");
        await f.clock.advance(120_000);
        expect(calls).toBe(1);
        return;
      }
      expect(f.state.getWebhookDelivery("1")?.status).toBe(failure === "settlement" ? "running" : "deferred");
      await f.clock.advance(120_000);
      expect(calls).toBe(2);
      expect(f.state.getWebhookDelivery("1")?.status).toBe("superseded");
      expect(worker.ownershipLost).toBe(false);
    } finally {
      await worker.stop();
      await f.close();
    }
  });
}

test("lanes serialize independently, renew on 60s tick and cancel all timers", async () => {
  const f = await webhookWorkerFixture();
  const review = controlledWork();
  const ack = controlledWork();
  const acknowledgements: string[] = [];
  const executions: string[] = [];
  let ticks = 0;
  const worker = startWebhookWorker({
    state: f.state,
    clock: f.clock,
    owner: "worker",
    async acknowledge(row, ctx) {
      acknowledgements.push(row.delivery_id);
      if (row.delivery_id === "2") await ack.promise;
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(row),
        delivery_id: row.delivery_id,
        owner: ctx.owner,
        status: "queued",
        now: new Date(f.clock.now()).toISOString(),
      });
    },
    async execute(row, ctx) {
      executions.push(row.delivery_id);
      await review.promise;
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(row),
        delivery_id: row.delivery_id,
        owner: ctx.owner,
        status: "superseded",
        now: new Date(f.clock.now()).toISOString(),
      });
    },
    async maintain() {
      ticks++;
    },
  });
  try {
    f.delivery("1");
    worker.notify();
    await f.clock.advance(0);
    expect(executions).toEqual(["1"]);
    f.delivery("2");
    f.delivery("3");
    worker.notify();
    await f.clock.advance(0);
    expect(acknowledgements).toEqual(["1", "2"]);
    await f.clock.advance(60_000);
    expect(ticks).toBe(1);
    expect(executions).toEqual(["1"]);
    ack.resolve();
    await f.clock.advance(1);
    expect(acknowledgements).toEqual(["1", "2", "3"]);
    review.resolve();
    await f.clock.advance(3);
    expect(executions).toEqual(["1", "2", "3"]);
    await worker.stop();
    expect(f.clock.pending).toBe(0);
    await f.clock.advance(24 * 60 * 60_000);
    expect(ticks).toBe(1);
  } finally {
    ack.resolve();
    review.resolve();
    await worker.stop();
    await f.close();
  }
});

test("stop aborts active callbacks and retains the lease until every callback settles", async () => {
  const f = await webhookWorkerFixture();
  const work = [controlledWork(), controlledWork(), controlledWork()];
  const contexts: WebhookWorkContext[] = [];
  const aborted: string[] = [];
  const hold = async (lane: string, ctx: WebhookWorkContext, index: number) => {
    contexts.push(ctx);
    ctx.signal.addEventListener("abort", () => aborted.push(lane), { once: true });
    await work[index]?.promise;
  };
  const worker = startWebhookWorker({
    state: f.state,
    clock: f.clock,
    owner: "worker",
    async acknowledge(row, ctx) {
      if (row.delivery_id === "2") return hold("ack", ctx, 0);
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(row),
        delivery_id: row.delivery_id,
        owner: ctx.owner,
        status: "queued",
        now: new Date(f.clock.now()).toISOString(),
      });
    },
    execute: (_row, ctx) => hold("execution", ctx, 1),
    maintain: (ctx) => hold("maintenance", ctx, 2),
  });
  try {
    f.delivery("1");
    worker.notify();
    await f.clock.advance(0);
    f.delivery("2");
    worker.notify();
    await f.clock.advance(60_000);
    expect(contexts).toHaveLength(3);
    expect(contexts.every((ctx) => ctx.owns() && !ctx.signal.aborted)).toBe(true);
    let stopped = false;
    const stopping = worker.stop().then(() => {
      stopped = true;
    });
    expect(aborted.sort()).toEqual(["execution", "maintenance"]);
    expect(contexts.every((ctx) => ctx.owns())).toBe(true);
    expect(contexts.find((ctx) => !ctx.signal.aborted)).toBeTruthy();
    expect(f.clock.pending).toBe(1);
    for (const pending of work) {
      await f.clock.flush();
      expect(stopped).toBe(false);
      expect(f.state.ownsWebhookWorker("worker")).toBe(true);
      pending.resolve();
    }
    await stopping;
    expect(stopped).toBe(true);
    expect(f.state.ownsWebhookWorker("worker")).toBe(false);
    worker.notify();
    await f.clock.advance(60_000);
    expect(f.clock.pending).toBe(0);
    expect(contexts).toHaveLength(3);
  } finally {
    for (const pending of work) pending.resolve();
    await worker.stop();
    await f.close();
  }
});

test("shutdown cleanup deadline is injectable and fences late callbacks", async () => {
  const f = await webhookWorkerFixture();
  const work = controlledWork();
  let context: WebhookWorkContext | undefined;
  const worker = startWebhookWorker({
    state: f.state,
    clock: f.clock,
    owner: "worker",
    shutdownDeadlineMs: 15,
    acknowledge: async (_row, ctx) => {
      context = ctx;
      await work.promise;
    },
    execute: async () => {},
    maintain: async () => {},
  });
  try {
    f.delivery("1");
    worker.notify();
    await f.clock.advance(0);
    let done = false;
    const stopping = worker.stop().then(() => {
      done = true;
    });
    await f.clock.advance(14);
    expect(done).toBe(false);
    await f.clock.advance(1);
    await stopping;
    expect(context?.owns()).toBe(false);
    expect(f.state.ownsWebhookWorker("worker")).toBe(false);
    work.resolve();
    await f.clock.flush();
  } finally {
    work.resolve();
    await worker.stop();
    await f.close();
  }
});

test("future retries wait for persisted due time instead of spinning", async () => {
  const f = await webhookWorkerFixture();
  f.delivery("1");
  let calls = 0;
  const worker = startWebhookWorker({
    state: f.state,
    clock: f.clock,
    async acknowledge(row, ctx) {
      calls++;
      f.state.transitionWebhookDelivery({
        ...webhookClaimFence(row),
        delivery_id: row.delivery_id,
        owner: ctx.owner,
        status: "deferred",
        phase: "authorization",
        now: new Date(f.clock.now()).toISOString(),
      });
    },
    async execute() {},
    async maintain() {},
  });
  try {
    await f.clock.advance(0);
    expect(calls).toBe(1);
    await f.clock.advance(29_999);
    expect(calls).toBe(1);
    await f.clock.advance(1);
    expect(calls).toBe(2);
  } finally {
    await worker.stop();
    expect(f.clock.pending).toBe(0);
    await f.close();
  }
});
