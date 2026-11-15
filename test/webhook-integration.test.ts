import { Database } from "bun:sqlite";
import { expect, setSystemTime, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWebhookStatus, startWebhookServe, webhookIntentLine } from "../src/cli/webhook.ts";
import { StateDb } from "../src/state/db.ts";
import { webhookClaimFence } from "../src/webhook/lifecycle.ts";
import { startWebhookServer } from "../src/webhook/server.ts";

import { startWebhookService } from "../src/webhook/service.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

for (const hostTime of ["2026-09-29T00:00:00Z", "2026-11-01T00:00:00Z"]) {
  test(`service fixture aligns persistence and delivery clocks from host time ${hostTime}`, async () => {
    setSystemTime(new Date(hostTime));
    const f = await serviceFixture();
    const worker = startWebhookService({ ...f, owner: "worker", mode: "ack-only", now: f.clock.now });
    try {
      f.enqueue();
      worker.notify();
      await f.clock.advance(10);
      expect(f.effects).toEqual(["eyes", "reply", "confused", "delete"]);
      expect(f.state.getPrCommand(f.key)).toMatchObject({ status: "refused", stuck_at: null });
      expect(f.state.getPrCommand(f.key)?.acked_at).toBeTruthy();
      expect(Date.now()).toBe(f.clock.now());
      await f.clock.advance(25 * 3_600_000);
      expect(Date.now()).toBe(f.clock.now());
    } finally {
      await worker.stop();
      f.state.close();
    }
  });
}

for (const mode of ["ack-only", "execute"] as const) {
  test(`${mode} service runs full offline lifecycle`, async () => {
    const f = await serviceFixture();
    const worker = startWebhookService({
      ...f,
      owner: "worker",
      mode,
      now: () => f.clock.now(),
      deps: {
        runner: f.runner,
        review: async (options) => {
          expect(options.force).toBe(false);
          if (!options.runner) throw new Error("missing runner fixture");
          if (!options.wrapRunner) throw new Error("missing runner decorator");
          await options
            .wrapRunner(options.runner, "a".repeat(40))
            .run({ agent: "reviewer", prompt: "", cwd: "." });
          f.effects.push("review");
          return { exitCode: 0, text: "", posted: true, findings: 0, inline: 0, overflow: 0 };
        },
      },
    });
    try {
      f.enqueue();
      worker.notify();
      await f.clock.advance(60_010);
      expect(f.state.getWebhookDelivery("d")?.status).toBe("done");
      expect(f.effects).toEqual(
        mode === "ack-only" ? ["eyes", "reply", "confused", "delete"] : ["eyes", "run", "review", "delete"],
      );
    } finally {
      await worker.stop();
      f.state.close();
    }
  });
}

for (const mode of ["ack-only", "execute"] as const) {
  test(`${mode} binding failure leaves no orphan receipt and retries undispatched work`, async () => {
    const f = await serviceFixture();
    const fault = spyOn(f.state, "bindWebhookCommandClaim").mockImplementationOnce(() => {
      expect(f.state.getPrCommand(f.key)?.status).toBe("claimed");
      throw new Error("crash between receipt insert and delivery binding");
    });
    const worker = startWebhookService({
      ...f,
      owner: "worker",
      mode,
      now: () => f.clock.now(),
      deps: {
        runner: f.runner,
        review: async (options) => {
          expect(options.force).toBe(false);
          if (!options.runner) throw new Error("missing runner fixture");
          if (!options.wrapRunner) throw new Error("missing runner decorator");
          await options
            .wrapRunner(options.runner, "a".repeat(40))
            .run({ agent: "reviewer", prompt: "", cwd: "." });
          return { exitCode: 0, text: "", posted: true, findings: 0, inline: 0, overflow: 0 };
        },
      },
    });
    try {
      f.enqueue();
      worker.notify();
      await f.clock.advance(10);
      expect(fault).toHaveBeenCalledTimes(1);
      expect(f.state.getPrCommand(f.key)).toBeNull();
      expect(f.state.getWebhookDelivery("d")).toMatchObject({
        status: "deferred",
        retry_phase: "execution",
        command_claim_token: null,
        dispatched_at: null,
      });
      expect(f.effects).toEqual(["eyes"]);
      fault.mockRestore();
      await f.clock.advance(30_000);
      expect(f.state.getWebhookDelivery("d")?.status).toBe("done");
      expect(f.state.getPrCommand(f.key)?.status).toBe(mode === "execute" ? "completed" : "refused");
      expect(f.effects.filter((effect) => effect === "run")).toHaveLength(mode === "execute" ? 1 : 0);
    } finally {
      fault.mockRestore();
      await worker.stop();
      f.state.close();
    }
  });
}

for (const point of ["eyes", "reply"] as const) {
  test(`service crash after ${point} POST recovers without duplicate reply`, async () => {
    const f = await serviceFixture();
    const crash =
      point === "eyes"
        ? spyOn(f.state, "recordPrCommandReactionAdded").mockImplementationOnce(() => {
            throw new Error("crash after eyes POST");
          })
        : spyOn(f.state, "markPrCommandReplyPosted").mockImplementationOnce(() => {
            throw new Error("crash after reply POST");
          });
    const first = startWebhookService({ ...f, owner: "worker", mode: "ack-only", now: () => f.clock.now() });
    f.enqueue();
    first.notify();
    await f.clock.advance(10);
    await first.stop();
    expect(crash).toHaveBeenCalledTimes(1);
    expect(f.effects.filter((effect) => effect === point)).toHaveLength(1);
    crash.mockRestore();
    f.state.acquireServiceLease({ name: "webhook-worker", owner: "next", now: f.at });
    const next = startWebhookService({ ...f, owner: "next", mode: "ack-only", now: () => f.clock.now() });
    try {
      // Callback failures now persist backoff rather than requiring a restart.
      expect(f.state.getWebhookDelivery("d")?.status).toBe("deferred");
      await f.clock.advance(60_000);
      expect(f.effects.filter((effect) => effect === "reply")).toHaveLength(1);
      expect(f.effects).toContain("delete");
      expect(f.state.getPrCommand(f.key)?.acked_at).toBeTruthy();
    } finally {
      crash.mockRestore();
      await next.stop();
      f.state.close();
    }
  });
}

for (const command of ["ignore", "fix"] as const) {
  test(`shutdown before completing free ${command} releases its claim and restart completes once`, async () => {
    const f = await serviceFixture();
    f.comment.body = `@revu ${command}`;
    const blocked = Promise.withResolvers<{ status: "ok"; threads: []; notes: [] }>();
    let stopping: Promise<void> | undefined;
    f.provider.listThreads = async () => blocked.promise;
    const worker = startWebhookService({
      ...f,
      owner: "worker",
      mode: "execute",
      now: () => f.clock.now(),
      deps: { runner: f.runner },
    });
    const renew = f.state.renewPrCommand.bind(f.state);
    const spy = spyOn(f.state, "renewPrCommand").mockImplementation((input) => {
      const result = renew(input);
      if (command === "ignore" && !stopping) stopping = worker.stop();
      return result;
    });
    let next: ReturnType<typeof startWebhookService> | undefined;
    try {
      f.state.admitWebhookDelivery(
        {
          delivery_id: "free",
          ...f.key,
          event: "issue_comment",
          actor: "owner",
          command,
          body_digest: "c".repeat(64),
          created_at: f.at,
          received_at: f.at,
        },
        { status: "pending_ack" },
      );
      worker.notify();
      await f.clock.advance(10);
      if (command === "fix") {
        expect(f.state.getPrCommand(f.key)?.status).toBe("claimed");
        stopping = worker.stop();
      }
      await stopping;
      spy.mockRestore();
      expect(f.state.getPrCommand(f.key)).toBeNull();
      expect(f.state.getWebhookDelivery("free")).toMatchObject({
        status: "deferred",
        retry_phase: "execution",
        dispatched_at: null,
      });
      blocked.resolve({ status: "ok", threads: [], notes: [] });
      await f.clock.flush();
      expect(f.effects).toEqual(["eyes"]);
      f.state.acquireServiceLease({ name: "webhook-worker", owner: "next", now: f.at });
      next = startWebhookService({
        ...f,
        owner: "next",
        mode: "execute",
        now: () => f.clock.now(),
        deps: { runner: f.runner },
      });
      await f.clock.advance(3_600_000);
      expect(f.state.getPrCommand(f.key)?.status).toBe("completed");
      expect(f.state.getWebhookDelivery("free")?.status).toBe("done");
      expect(f.effects).toEqual(["eyes", "reply", "+1", "delete"]);
    } finally {
      spy.mockRestore();
      blocked.resolve({ status: "ok", threads: [], notes: [] });
      await worker.stop();
      await next?.stop();
      f.state.close();
    }
  });
}

for (const dispatched of [false, true]) {
  test(`shutdown ${dispatched ? "after" : "before"} Runner dispatch persists the correct terminal/deferred state`, async () => {
    const f = await serviceFixture();
    const entered = Promise.withResolvers<void>();
    f.runner.run = async (opts) => {
      entered.resolve();
      return new Promise((_, reject) =>
        opts.signal?.addEventListener("abort", () => reject(opts.signal?.reason), { once: true }),
      );
    };
    const worker = startWebhookService({
      ...f,
      owner: "worker",
      mode: "execute",
      now: () => f.clock.now(),
      deps: {
        runner: f.runner,
        review: async (options) => {
          if (!dispatched) {
            entered.resolve();
            await new Promise((_, reject) =>
              options.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true }),
            );
          }
          if (!options.runner) throw new Error("missing runner fixture");
          if (!options.wrapRunner) throw new Error("missing runner decorator");
          await options
            .wrapRunner(options.runner, "a".repeat(40))
            .run({ agent: "reviewer", prompt: "", cwd: "." });
          return { exitCode: 0, text: "", posted: false, findings: 0, inline: 0, overflow: 0 };
        },
      },
    });
    try {
      f.enqueue();
      worker.notify();
      await f.clock.advance(10);
      await entered.promise;
      await worker.stop();
      const receipt = f.state.getPrCommand(f.key);
      expect(receipt?.status ?? null).toBe(dispatched ? "failed" : null);
      expect(f.state.getWebhookDelivery("d")?.status).toBe(dispatched ? "done" : "deferred");
      if (dispatched) expect(receipt?.reply).toContain("Interrupted by shutdown");
      expect(f.state.ownsWebhookWorker("worker")).toBe(false);
    } finally {
      await worker.stop();
      f.state.close();
    }
  });
}

for (const dispatched of [false, true]) {
  test(`dead owner ${dispatched ? "dispatched" : "undispatched"} receipt recovery never strands a claim`, async () => {
    const f = await serviceFixture();
    f.enqueue();
    f.state.claimWebhookDelivery({ delivery_id: "d", owner: "worker", lane: "ack", now: f.at });
    f.state.transitionWebhookDelivery({
      ...webhookClaimFence(f.state.getWebhookDelivery("d")),
      delivery_id: "d",
      owner: "worker",
      status: "queued",
      now: f.at,
    });
    f.state.claimWebhookDelivery({ delivery_id: "d", owner: "worker", lane: "execution", now: f.at });
    f.state.claimWebhookPrCommand({
      ...webhookClaimFence(f.state.getWebhookDelivery("d")),
      delivery_id: "d",
      owner: "worker",
      ...f.key,
      command: "review",
      actor: "owner",
      target_head: f.pr.head_sha,
      body_digest: "c".repeat(64),
      created_at: f.at,
      claim_token: "dead",
    });
    f.state.bindWebhookCommandClaim({
      ...webhookClaimFence(f.state.getWebhookDelivery("d")),
      delivery_id: "d",
      owner: "worker",
      token: "dead",
    });
    if (dispatched)
      f.state.markWebhookDispatched({
        prepared_head: "a".repeat(40),
        ...webhookClaimFence(f.state.getWebhookDelivery("d")),
        delivery_id: "d",
        owner: "worker",
        now: f.at,
      });
    f.state.releaseServiceLease({ name: "webhook-worker", owner: "worker" });
    f.state.acquireServiceLease({ name: "webhook-worker", owner: "replacement", now: f.at });
    const worker = startWebhookService({
      ...f,
      owner: "replacement",
      mode: "ack-only",
      now: () => f.clock.now(),
    });
    try {
      await f.clock.advance(60_010);
      expect(f.state.getWebhookDelivery("d")?.status).toBe("done");
      expect(f.state.getPrCommand(f.key)?.status).toBe(dispatched ? "failed" : "refused");
      expect(f.effects).not.toContain("run");
    } finally {
      await worker.stop();
      f.state.close();
    }
  });
}

test("service lease takeover aborts dispatched execution and preserves replacement ownership", async () => {
  const f = await serviceFixture();
  const entered = Promise.withResolvers<void>();
  f.runner.run = async (opts) => {
    entered.resolve();
    return new Promise((_, reject) =>
      opts.signal?.addEventListener("abort", () => reject(opts.signal?.reason), { once: true }),
    );
  };
  const worker = startWebhookService({
    ...f,
    owner: "worker",
    mode: "execute",
    now: () => f.clock.now(),
    deps: {
      runner: f.runner,
      review: async (options) => {
        if (!options.runner) throw new Error("missing runner");
        if (!options.wrapRunner) throw new Error("missing runner decorator");
        await options
          .wrapRunner(options.runner, "a".repeat(40))
          .run({ agent: "reviewer", prompt: "", cwd: "." });
        return { exitCode: 0, text: "", posted: false, findings: 0, inline: 0, overflow: 0 };
      },
    },
  });
  try {
    f.enqueue();
    worker.notify();
    await f.clock.advance(10);
    await entered.promise;
    f.state.acquireServiceLease({
      name: "webhook-worker",
      owner: "replacement",
      now: new Date(f.clock.now() + 600_000).toISOString(),
    });
    await f.clock.advance(60_000);
    await worker.stop();
    expect(worker.ownershipLost).toBe(true);
    expect(f.state.getPrCommand(f.key)?.status).toBe("failed");
    expect(f.state.getPrCommand(f.key)?.reply).toContain("Interrupted by shutdown");
    expect(f.state.ownsWebhookWorker("replacement")).toBe(true);
    expect(f.effects).not.toContain("reply");
  } finally {
    await worker.stop();
    f.state.close();
  }
});

test("all-PR maintenance recovers and delivers a poll-created stale receipt", async () => {
  const f = await serviceFixture();
  f.state.claimPrCommand({
    ...f.key,
    command: "review",
    actor: "owner",
    target_head: f.pr.head_sha,
    body_digest: "c".repeat(64),
    created_at: f.at,
    claim_token: "dead",
  });
  await f.clock.advance(700_000);
  const worker = startWebhookService({
    ...f,
    owner: "worker",
    mode: "ack-only",
    now: f.clock.now,
  });
  try {
    await f.clock.advance(60_000);
    expect(f.state.getPrCommand(f.key)?.status).toBe("failed");
    expect(f.effects).toContain("reply");
  } finally {
    await worker.stop();
    f.state.close();
  }
});

const secret = "SENSITIVE-secret";
const repositories = [{ repo: "owner/repo", installationId: 7, expectedBotLogin: "revu[bot]" }];
const input = {
  event: "issue_comment",
  repo: "owner/repo",
  pr: 12,
  comment_id: "123",
  actor: "human",
  body_digest: "a".repeat(64),
  command: "review" as const,
  created_at: "2026-10-29T00:00:00Z",
  received_at: "2026-10-29T00:00:00Z",
};
function envelope(action = "created", commentId = 123) {
  return {
    action,
    repository: { full_name: "owner/repo" },
    installation: { id: 7 },
    issue: { number: 12, pull_request: {} },
    comment: {
      id: commentId,
      body: "@revu review\nSENSITIVE-body",
      created_at: input.created_at,
      user: { login: "human", type: "User" },
    },
  };
}
function signed(payload: unknown, id: string) {
  const body = JSON.stringify(payload);
  return {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "x-github-delivery": id,
      "x-github-event": "issue_comment",
      "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
    },
  };
}

test("active serve responds before worker GitHub calls and drains full ack-only lifecycle", async () => {
  const f = await serviceFixture();
  f.config.webhook.listen = "127.0.0.1:8787";
  f.state.releaseServiceLease({ name: "webhook-worker", owner: "worker" });
  let reads = 0;
  const prInfo = f.provider.prInfo;
  f.provider.prInfo = async (ref) => {
    reads++;
    return prInfo(ref);
  };
  const serve = await startWebhookServe(f.config, {
    state: f.state,
    ackOnly: true,
    provider: f.provider,
    repositories: f.repositories,
    clock: f.clock,
    now: () => f.clock.now(),
    startServer: (options) => startWebhookServer({ ...options, port: 0 }),
    loadSecret: async () => secret,
    stdout: () => {},
  });
  try {
    const payload = {
      ...envelope(),
      repository: { full_name: "o/r" },
      installation: { id: 1 },
      issue: { number: 1, pull_request: {} },
      comment: { ...envelope().comment, created_at: f.at, user: { login: "owner", type: "User" } },
    };
    const response = await fetch(
      new URL("/github/webhooks", serve.server.server.url),
      signed(payload, "active"),
    );
    expect(response.status).toBe(202);
    expect(reads).toBe(0);
    expect(f.effects).toEqual([]);
    await f.clock.advance(10);
    expect(f.effects).toEqual(["eyes", "reply", "confused", "delete"]);
    expect(f.state.getWebhookDelivery("active")?.status).toBe("done");
  } finally {
    await serve.stop();
    f.state.close();
  }
});

test("loopback port zero acceptance, preview, restart and metadata-only status", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-webhook-integration-"));
  const path = join(dir, "state.db");
  let state = await StateDb.open(path);
  const lines: string[] = [];
  const server = startWebhookServer({
    state,
    secret,
    repositories,
    port: 0,
    hostname: "127.0.0.1",
    onAccepted: (row) => lines.push(webhookIntentLine(row)),
  });
  const url = new URL("/github/webhooks", server.server.url);
  try {
    expect((await fetch(url, signed(envelope(), "one"))).status).toBe(202);
    expect((await fetch(url, signed(envelope(), "one"))).status).toBe(200);
    expect((await fetch(url, signed(envelope("edited"), "edit"))).status).toBe(200);
    expect(lines.length).toBe(1);
    expect(lines.join(" ")).not.toContain("SENSITIVE");
    await server.stop();
    state.close();
    state = await StateDb.open(path);
    expect(state.getWebhookDelivery("one")?.status).toBe("observed");
    expect(state.getPrCommand({ repo: "owner/repo", pr: 12, comment_id: "123" })).toBeNull();
    const output: string[] = [];
    const status = await runWebhookStatus({
      state,
      outputFormat: "json",
      stdout: (line) => output.push(line),
    });
    expect(status.counts.observed).toBe(1);
    expect(status.recent.length).toBe(1);
    expect(output.join(" ")).not.toContain("SENSITIVE");
    expect(output.join(" ")).not.toContain("body_digest");
  } finally {
    await server.stop();
    state.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("contended admission fails fast while independent HTTP requests remain responsive", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-webhook-contention-"));
  const path = join(dir, "state.db");
  const state = await StateDb.open(path);
  const locker = new Database(path);
  const lines: string[] = [];
  const server = startWebhookServer({
    state,
    secret,
    repositories,
    port: 0,
    onAccepted: () => lines.push("accepted"),
  });
  const url = new URL("/github/webhooks", server.server.url);
  let locked = false;
  try {
    locker.exec("BEGIN IMMEDIATE");
    locked = true;
    const start = performance.now();
    const admission = fetch(url, signed(envelope(), "contended"));
    const ping = {
      ...signed({}, "ping"),
      headers: { ...signed({}, "ping").headers, "x-github-event": "ping" },
    };
    const responses = await Promise.all([admission, fetch(url, ping)]);
    expect(performance.now() - start).toBeLessThan(1000);
    expect(responses.map((response) => response.status)).toEqual([500, 200]);
    expect(state.getWebhookDelivery("contended")).toBeNull();
    expect(lines).toEqual([]);
    expect(state.diagnostics().busyTimeout).toBe(5000);
    locker.exec("ROLLBACK");
    locked = false;
    expect((await fetch(url, signed(envelope(), "contended"))).status).toBe(202);
    expect(lines).toEqual(["accepted"]);
  } finally {
    if (locked) locker.exec("ROLLBACK");
    await server.stop();
    locker.close();
    state.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("deletion scopes cancellation, leaves running/terminal/observed and unrelated rows unchanged", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-webhook-cancel-"));
  const path = join(dir, "state.db");
  const state = await StateDb.open(path);
  const raw = new Database(path);
  const server = startWebhookServer({ state, secret, repositories, port: 0, hostname: "127.0.0.1" });
  const url = new URL("/github/webhooks", server.server.url);
  try {
    for (const status of ["queued", "running", "done", "observed", "unrelated-comment", "unrelated-pr"]) {
      state.admitWebhookDelivery({
        ...input,
        delivery_id: status,
        ...(status === "unrelated-comment" ? { comment_id: "999" } : {}),
        ...(status === "unrelated-pr" ? { pr: 99 } : {}),
      });
      if (status !== "observed")
        raw.run("UPDATE webhook_deliveries SET status = ? WHERE delivery_id = ?", [
          status.startsWith("unrelated") ? "queued" : status,
          status,
        ]);
    }
    expect((await fetch(url, signed(envelope("deleted", 888), "unknown"))).status).toBe(200);
    expect(state.getWebhookDelivery("queued")?.status).toBe("queued");
    expect((await fetch(url, signed(envelope("deleted"), "delete"))).status).toBe(200);
    expect((await fetch(url, signed(envelope("deleted"), "delete"))).status).toBe(200);
    expect(state.getWebhookDelivery("queued")?.status).toBe("cancelled");
    for (const status of ["running", "done", "observed"] as const)
      expect(state.getWebhookDelivery(status)?.status).toBe(status);
    for (const status of ["unrelated-comment", "unrelated-pr"])
      expect(state.getWebhookDelivery(status)?.status).toBe("queued");
    expect(state.getWebhookDelivery("delete")).toBeNull();
    expect(state.getWebhookDelivery("unknown")).toBeNull();
    expect(state.getPrCommand({ repo: "owner/repo", pr: 12, comment_id: "123" })).toBeNull();
  } finally {
    await server.stop();
    raw.close();
    state.close();
    await rm(dir, { recursive: true, force: true });
  }
});
