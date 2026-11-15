import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { buildCommandHost } from "../src/feedback/command-host.ts";
import { acknowledgeWebhook } from "../src/webhook/acknowledgement.ts";
import { executeWebhook } from "../src/webhook/execution.ts";
import { serviceFixture } from "./helpers/webhook-worker/service-fixture.ts";

afterEach(() => setSystemTime());

test("acknowledged webhook executes after lease deferral crosses the intake age limit", async () => {
  const f = await serviceFixture();
  setSystemTime(f.clock.now());
  f.config.webhook.max_command_age_hours = 1;
  const repo = f.config.repos[0];
  if (!repo) throw new Error("missing repo");
  const lease = spyOn(f.state, "acquirePrReviewLease").mockReturnValueOnce(false);
  const context = {
    owner: "worker",
    signal: new AbortController().signal,
    owns: () => f.state.ownsWebhookWorker("worker"),
  };
  const options = {
    mode: "execute" as const,
    state: f.state,
    now: () => f.clock.now(),
    host: {
      config: f.config,
      repo,
      repoPath: ".",
      provider: f.provider,
      state: f.state,
      expectedBotLogin: "revu[bot]",
      deps: {
        runner: f.runner,
        review: async () => {
          f.effects.push("review");
          return { exitCode: 0, text: "", posted: false, findings: 0, inline: 0, overflow: 0 };
        },
      },
    },
  };
  const claim = (lane: "ack" | "execution") => {
    const delivery = f.state.claimWebhookDelivery({
      delivery_id: "d",
      owner: "worker",
      lane,
      now: new Date(f.clock.now()).toISOString(),
    });
    if (!delivery) throw new Error("missing delivery claim");
    return delivery;
  };
  try {
    f.enqueue();
    await acknowledgeWebhook(
      {
        state: f.state,
        vcs: f.provider,
        maxCommandAgeHours: 1,
        expectedBotLogin: "revu[bot]",
        now: options.now,
      },
      claim("ack"),
      context,
    );
    expect(f.state.getWebhookDelivery("d")?.status).toBe("queued");
    await executeWebhook(options, claim("execution"), context);
    expect(f.state.getWebhookDelivery("d")).toMatchObject({
      status: "deferred",
      retry_phase: "execution",
    });
    expect(f.state.getPrCommand(f.key)).toBeNull();
    expect(f.effects).toEqual(["eyes"]);

    lease.mockRestore();
    await f.clock.advance(2 * 3_600_000);
    setSystemTime(f.clock.now());
    f.state.renewServiceLease({
      name: "webhook-worker",
      owner: "worker",
      now: new Date(f.clock.now()).toISOString(),
    });
    await executeWebhook(options, claim("execution"), context);
    expect(f.state.getWebhookDelivery("d")?.status).toBe("done");
    expect(f.state.getPrCommand(f.key)?.status).toBe("completed");
    expect(f.effects).toEqual(["eyes", "review", "reply", "delete"]);
  } finally {
    lease.mockRestore();
    f.state.close();
  }
});

for (const maxCommandAgeHours of [undefined, 12]) {
  test(`webhook host uses ${maxCommandAgeHours === undefined ? "configured" : "explicit"} command age`, async () => {
    const f = await serviceFixture();
    setSystemTime(f.clock.now());
    f.config.webhook.max_command_age_hours = 48;
    const repo = f.config.repos[0];
    if (!repo) throw new Error("missing repo");
    const host = buildCommandHost({
      ...f,
      expectedBotLogin: "revu[bot]",
      repo,
      repoPath: ".",
      now: () => f.clock.now(),
      deps: { runner: f.runner },
      ...(maxCommandAgeHours !== undefined ? { maxCommandAgeHours } : {}),
    });
    try {
      expect(host.opts.maxCommandAgeHours).toBe(maxCommandAgeHours ?? 48);
      const result = await host.process({
        ...f.comment,
        body: "@revu ignore",
        created_at: new Date(f.clock.now() - 25 * 3_600_000).toISOString(),
      });
      if (maxCommandAgeHours === undefined) {
        expect(result.dispatch).toBe("terminal");
        expect(f.state.getPrCommand(f.key)?.status).toBe("completed");
        expect(f.effects).toEqual(["eyes", "reply", "+1", "delete"]);
      } else {
        expect(result.dispatch).toBe("ignored");
        expect(f.state.getPrCommand(f.key)).toBeNull();
        expect(f.effects).toEqual([]);
      }
    } finally {
      host.release();
      f.state.close();
    }
  });
}

for (const ageHours of [48, 49]) {
  test(`configured command age ${ageHours === 48 ? "includes" : "rejects beyond"} the 48-hour boundary`, async () => {
    const f = await serviceFixture();
    setSystemTime(f.clock.now());
    f.config.webhook.max_command_age_hours = 48;
    const repo = f.config.repos[0];
    if (!repo) throw new Error("missing repo");
    const host = buildCommandHost({
      ...f,
      expectedBotLogin: "revu[bot]",
      repo,
      repoPath: ".",
      now: () => f.clock.now(),
      deps: { runner: f.runner },
    });
    try {
      const result = await host.process({
        ...f.comment,
        body: "@revu ignore",
        created_at: new Date(f.clock.now() - ageHours * 3_600_000).toISOString(),
      });
      expect(result.dispatch).toBe(ageHours === 48 ? "terminal" : "ignored");
      expect(f.state.getPrCommand(f.key)?.status ?? null).toBe(ageHours === 48 ? "completed" : null);
      expect(f.effects).toEqual(ageHours === 48 ? ["eyes", "reply", "+1", "delete"] : []);
    } finally {
      host.release();
      f.state.close();
    }
  });
}
