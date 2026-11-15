import { describe, expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import { StateDb } from "../src/state/db.ts";
import {
  WEBHOOK_SHUTDOWN_DEADLINE_MS,
  type WebhookClock,
  createWebhookHandler,
  startWebhookServer,
} from "../src/webhook/server.ts";

const secret = "secret-SENSITIVE";
const repositories = [{ repo: "owner/repo", installationId: 7, expectedBotLogin: "revu[bot]" }];
function payload(command = "review") {
  return {
    action: "created",
    repository: { full_name: "owner/repo" },
    installation: { id: 7 },
    issue: { number: 12, pull_request: {} },
    comment: {
      id: 123,
      body: `@revu ${command}\nSENSITIVE-PAYLOAD`,
      created_at: "2026-10-29T00:00:00Z",
      user: { login: "human", type: "User" },
    },
  };
}
function request(
  body = JSON.stringify(payload()),
  extra: Record<string, string> = {},
  url = "http://localhost/github/webhooks",
  method = "POST",
) {
  return new Request(url, {
    method,
    ...(method === "POST" ? { body } : {}),
    headers: {
      "content-type": "application/json",
      "x-github-event": "issue_comment",
      "x-github-delivery": "delivery",
      "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
      ...extra,
    },
  });
}
function clock() {
  let now = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  let sequence = 0;
  const api: WebhookClock = {
    now: () => now,
    setTimeout: (callback, ms) => {
      timers.set(++sequence, { at: now + ms, callback });
      return sequence;
    },
    clearTimeout: (id) => {
      timers.delete(id as number);
    },
  };
  return {
    api,
    timers,
    advance(ms: number) {
      now += ms;
      for (const timer of [...timers.values()]) if (timer.at <= now) timer.callback();
    },
  };
}

describe("receive-only HTTP", () => {
  for (const shutdownDeadlineMs of [undefined, 25]) {
    test(`force close is reserved for the shutdown deadline (${shutdownDeadlineMs ?? "default"})`, async () => {
      const time = clock();
      const service = startWebhookServer({
        state: {} as StateDb,
        secret,
        repositories,
        port: 0,
        clock: time.api,
        ...(shutdownDeadlineMs === undefined ? {} : { shutdownDeadlineMs }),
      });
      const stopTransport = service.server.stop.bind(service.server);
      let finish!: () => void;
      const graceful = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const stop = spyOn(service.server, "stop").mockImplementation((force) => {
        if (!force) return graceful;
        return stopTransport(true).then(finish);
      });
      try {
        const stopping = service.stop();
        expect(service.stop()).toBe(stopping);
        await Promise.resolve();
        expect(stop.mock.calls).toEqual([[]]);
        const deadline = shutdownDeadlineMs ?? WEBHOOK_SHUTDOWN_DEADLINE_MS;
        expect(deadline).toBe(shutdownDeadlineMs ?? 15_000);
        time.advance(deadline - 1);
        expect(stop.mock.calls).toEqual([[]]);
        time.advance(1);
        await stopping;
        expect(stop.mock.calls).toEqual([[], [true]]);
        expect(time.timers.size).toBe(0);
      } finally {
        stop.mockRestore();
        finish();
        await stopTransport(true);
      }
    });
  }

  test("draining rejects new HTTP requests and graceful stop clears its deadline", async () => {
    const time = clock();
    const service = startWebhookServer({
      state: {} as StateDb,
      secret,
      repositories,
      port: 0,
      clock: time.api,
    });
    const stop = spyOn(service.server, "stop");
    try {
      service.drain();
      const response = await fetch(new URL("/github/webhooks", service.server.url), { method: "POST" });
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ outcome: "draining" });
      await service.stop();
      expect(stop.mock.calls).toEqual([[]]);
      expect(time.timers.size).toBe(0);
      time.advance(15_000);
      expect(stop.mock.calls).toEqual([[]]);
    } finally {
      stop.mockRestore();
      await service.stop();
    }
  });

  test("admission database failures and caps recover without partial rows", async () => {
    const state = await StateDb.open(":memory:");
    let failure = true;
    let full = false;
    const handler = createWebhookHandler({
      secret,
      repositories,
      state: {
        cancelQueuedWebhookDeliveries: (input) => state.cancelQueuedWebhookDeliveries(input),
        admitWebhookDelivery(input, options) {
          if (failure) throw new Error("SENSITIVE-database");
          if (full) return { status: "full", scope: "global" };
          return state.admitWebhookDelivery(input, options);
        },
      },
    });
    try {
      expect((await handler.fetch(request())).status).toBe(500);
      expect(state.listWebhookDeliveries()).toEqual([]);
      failure = false;
      full = true;
      expect((await handler.fetch(request())).status).toBe(503);
      expect(state.listWebhookDeliveries()).toEqual([]);
      full = false;
      expect((await handler.fetch(request())).status).toBe(202);
    } finally {
      state.close();
    }
  });
  test("precedence, admission, duplicates, ignored and diagnostic privacy", async () => {
    const state = await StateDb.open(":memory:");
    const logs: string[] = [];
    const handler = createWebhookHandler({
      state,
      secret,
      repositories,
      log: (line) => logs.push(line),
      maxBodyBytes: 1024,
    });
    try {
      expect((await handler.fetch(request("bad", {}, "http://localhost/wrong", "GET"))).status).toBe(404);
      expect((await handler.fetch(request("bad", {}, undefined, "GET"))).status).toBe(405);
      expect((await handler.fetch(request("x".repeat(1025), { "content-type": "text/plain" }))).status).toBe(
        413,
      );
      expect(
        (await handler.fetch(request("bad", { "content-type": "text/plain", "x-hub-signature-256": "bad" })))
          .status,
      ).toBe(415);
      expect((await handler.fetch(request("bad", { "x-hub-signature-256": "bad" }))).status).toBe(401);
      expect((await handler.fetch(request("bad"))).status).toBe(400);
      expect((await handler.fetch(request("{}", { "x-github-event": "ping" }))).status).toBe(200);
      expect((await handler.fetch(request("{}"))).status).toBe(200);
      const statuses = await Promise.all([handler.fetch(request()), handler.fetch(request())]);
      expect(statuses.map((r) => r.status).sort()).toEqual([200, 202]);
      expect(state.webhookDeliveryCounts().observed).toBe(1);
      expect(state.getPrCommand({ repo: "owner/repo", pr: 12, comment_id: "123" })).toBeNull();
      handler.drain();
      expect((await handler.fetch(request())).status).toBe(503);
      expect((await handler.fetch(request("", {}, "http://localhost/wrong"))).status).toBe(404);
      expect(logs.join(" ")).not.toContain("SENSITIVE");
    } finally {
      state.close();
    }
  });

  test("streaming byte cap cancels before verification, ignoring misleading length", async () => {
    let cancelled = false;
    let verified = 0;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("éé"));
      },
      cancel() {
        cancelled = true;
      },
    });
    const handler = createWebhookHandler({
      state: {} as StateDb,
      secret,
      repositories,
      maxBodyBytes: 3,
      verify: () => {
        verified++;
        return true;
      },
    });
    const response = await handler.fetch(
      new Request("http://localhost/github/webhooks", {
        method: "POST",
        headers: { "content-length": "1" },
        body: stream,
      }),
    );
    expect(response.status).toBe(413);
    expect(cancelled).toBe(true);
    expect(verified).toBe(0);
    expect(stream.locked).toBe(false);
  });

  for (const kind of ["never", "partial", "trickle", "error", "abort"] as const) {
    test(`absolute deadline and cleanup: ${kind}`, async () => {
      const time = clock();
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      let cancelled = false;
      let verified = 0;
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
        cancel() {
          cancelled = true;
        },
      });
      const abort = new AbortController();
      const state = await StateDb.open(":memory:");
      const handler = createWebhookHandler({
        state,
        secret,
        repositories,
        clock: time.api,
        verify: () => {
          verified++;
          return true;
        },
      });
      try {
        const pending = handler.fetch(
          new Request("http://localhost/github/webhooks", {
            method: "POST",
            body: stream,
            signal: abort.signal,
          }),
        );
        if (kind === "partial" || kind === "trickle") {
          controller.enqueue(new TextEncoder().encode("{"));
          await Promise.resolve();
        }
        if (kind === "trickle") {
          time.advance(2500);
          controller.enqueue(new TextEncoder().encode(" "));
          await Promise.resolve();
          time.advance(2500);
        } else if (kind === "error") controller.error(new Error("SENSITIVE-stream"));
        else if (kind === "abort") abort.abort();
        else time.advance(5000);
        const response = await pending;
        expect(response.status).toBe(kind === "error" || kind === "abort" ? 400 : 408);
        expect(verified).toBe(0);
        expect(stream.locked).toBe(false);
        expect(time.timers.size).toBe(0);
        expect(cancelled || kind === "error").toBe(true);
        expect(state.webhookDeliveryCounts().observed).toBe(0);
        expect((await handler.fetch(request())).status).toBe(202);
      } finally {
        state.close();
      }
    });
  }

  test("abortPending cancels an active partial reader without acceptance", async () => {
    const state = await StateDb.open(":memory:");
    const time = clock();
    let cancelled = false;
    let accepted = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{"));
      },
      cancel() {
        cancelled = true;
      },
    });
    const handler = createWebhookHandler({
      state,
      secret,
      repositories,
      clock: time.api,
      onAccepted: () => {
        accepted = true;
      },
    });
    try {
      const pending = handler.fetch(
        new Request("http://localhost/github/webhooks", { method: "POST", body: stream }),
      );
      await Promise.resolve();
      handler.abortPending();
      const response = await pending;
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ outcome: "draining" });
      expect(cancelled).toBe(true);
      expect(stream.locked).toBe(false);
      expect(time.timers.size).toBe(0);
      expect(accepted).toBe(false);
      expect(state.listWebhookDeliveries()).toEqual([]);
    } finally {
      state.close();
    }
  });

  test("authentication limiter is per handler, one line per 60 seconds", async () => {
    const state = await StateDb.open(":memory:");
    const time = clock();
    const logs: string[] = [];
    const handler = createWebhookHandler({
      state,
      secret,
      repositories,
      clock: time.api,
      log: (line) => logs.push(line),
    });
    try {
      for (let i = 0; i < 10; i++)
        expect(
          (await handler.fetch(request("SENSITIVE", { "x-hub-signature-256": "SENSITIVE-signature" })))
            .status,
        ).toBe(401);
      expect(logs).toEqual(["webhook authentication failed"]);
      time.advance(60000);
      await handler.fetch(request("SENSITIVE", { "x-hub-signature-256": "" }));
      expect(logs.length).toBe(2);
      expect(state.listWebhookDeliveries()).toEqual([]);
    } finally {
      state.close();
    }
  });
});
