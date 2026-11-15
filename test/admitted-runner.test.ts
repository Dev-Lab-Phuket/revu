import { expect, test } from "bun:test";
import { admittedRunner, dailyBudgetRunner } from "../src/cli/admitted-runner.ts";
import { RunFailure, type Runner } from "../src/runner/runner.ts";

test("admission is once before concurrent dispatch and never during route discovery", async () => {
  let admissions = 0;
  let calls = 0;
  const base: Runner = {
    name: "direct",
    check: async () => ({ ok: true, detail: "offline" }),
    signature: async function () {
      expect(this).toBe(base);
      return "signature";
    },
    executionSignature: async function () {
      expect(this).toBe(base);
      return "execution";
    },
    freezeRoutes: async function () {
      expect(this).toBe(base);
    },
    run: async () => {
      expect(admissions).toBe(1);
      calls++;
      return {
        text: "[]",
        tokens_est: 0,
        usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
        steps: 0,
      };
    },
  };
  const wrapped = admittedRunner(base, () => {
    admissions++;
  });
  expect(wrapped.name).toBe(base.name);
  await wrapped.check();
  expect(await wrapped.signature?.("model", "agent")).toBe("signature");
  expect(await wrapped.executionSignature?.("model", "agent")).toBe("execution");
  await wrapped.freezeRoutes?.([], () => {}, undefined);
  expect(admissions).toBe(0);
  await Promise.all([
    wrapped.run({ agent: "reviewer", prompt: "", cwd: "." }),
    wrapped.run({ agent: "reviewer", prompt: "", cwd: "." }),
  ]);
  expect(admissions).toBe(1);
  expect(calls).toBe(2);
});

test("failed admission is a cached terminal policy failure and never delegates", async () => {
  let admissions = 0;
  let calls = 0;
  const cause = new Error("claim unavailable");
  const wrapped = admittedRunner(
    {
      name: "direct",
      check: async () => ({ ok: true, detail: "" }),
      run: async () => {
        calls++;
        throw new Error("must not run");
      },
    },
    () => {
      admissions++;
      throw cause;
    },
  );
  const outcomes = await Promise.allSettled(
    Array.from({ length: 3 }, () => wrapped.run({ agent: "gate", prompt: "", cwd: "." })),
  );
  const errors = outcomes.map((outcome) => (outcome.status === "rejected" ? outcome.reason : null));
  expect(errors[0]).toBeInstanceOf(RunFailure);
  expect(errors[1]).toBe(errors[0]);
  expect(errors[2]).toBe(errors[0]);
  expect(errors[0]).toMatchObject({
    cause,
    fatalCode: "policy",
    partial: { steps: 0, usageComplete: true, usage: { input: 0, output: 0, turns: 0 } },
  });
  expect(admissions).toBe(1);
  expect(calls).toBe(0);
});

test("composed admission preserves receiver binding and claim-budget-dispatch order", async () => {
  const events: string[] = [];
  let spend = { cost_usd: 0, cost_complete: true };
  let frozen = false;
  const result = {
    text: "[]",
    tokens_est: 0,
    steps: 0,
    usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
  };
  const base: Runner = {
    name: "bound",
    check: async function () {
      expect(this).toBe(base);
      return { ok: true, detail: "offline" };
    },
    signature: async function () {
      expect(this).toBe(base);
      return "signature";
    },
    executionSignature: async function () {
      expect(this).toBe(base);
      return "execution";
    },
    freezeRoutes: async function () {
      expect(this).toBe(base);
      frozen = true;
    },
    billingForModel: function (model) {
      expect(this).toBe(base);
      return frozen && model === "sub" ? "subscription" : "api";
    },
    run: async function (options) {
      expect(this).toBe(base);
      events.push(options.agent);
      return result;
    },
  };
  const wrapped = admittedRunner(
    dailyBudgetRunner(
      base,
      () => {
        events.push("budget");
        return spend;
      },
      1,
      () => events.push("dispatch"),
    ),
    () => events.push("claim"),
  );
  expect(wrapped.name).toBe("bound");
  await wrapped.check();
  expect(await wrapped.signature?.("model", "reviewer")).toBe("signature");
  expect(await wrapped.executionSignature?.("model", "reviewer")).toBe("execution");
  await wrapped.freezeRoutes?.(["sub", "paid"], () => {});
  expect(wrapped.billingForModel?.("sub")).toBe("subscription");
  expect(events).toEqual([]);
  const options = { model: "paid", agent: "gate", prompt: "", cwd: "." };
  expect(await wrapped.run(options)).toBe(result);
  spend = { cost_usd: 1, cost_complete: true };
  await expect(wrapped.run(options)).rejects.toMatchObject({
    fatalCode: "policy",
    partial: { usageComplete: true, steps: 0 },
  });
  expect(await wrapped.run({ ...options, model: "sub", agent: "reviewer" })).toBe(result);
  spend = { cost_usd: 0, cost_complete: false };
  await expect(wrapped.run({ ...options, model: "sub" })).rejects.toBeInstanceOf(RunFailure);
  expect(events).toEqual([
    "claim",
    "budget",
    "dispatch",
    "gate",
    "budget",
    "budget",
    "dispatch",
    "reviewer",
    "budget",
  ]);
});

test("daily admission follows final escalated routes and checks every early-stage dispatch", async () => {
  let routes = new Set<string>();
  const calls: string[] = [];
  let complete = true;
  const base: Runner = {
    name: "direct",
    check: async () => ({ ok: true, detail: "" }),
    freezeRoutes: async (models) => {
      routes = new Set(models);
    },
    billingForModel: (model) =>
      !routes.has(model) ? undefined : model === "security-paid" ? "api" : "subscription",
    run: async (options) => {
      calls.push(options.model ?? "unknown");
      return {
        text: "[]",
        tokens_est: 0,
        steps: 1,
        usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
      };
    },
  };
  const runner = dailyBudgetRunner(base, () => ({ cost_usd: 0, cost_complete: complete }), 0);
  // Authoritative planning can add deep/security routes without a stale poll roster.
  await runner.freezeRoutes?.(["deep-sub", "security-paid", "gate-sub"], () => {});
  await runner.run({ model: "gate-sub", agent: "gate", prompt: "", cwd: "." });
  await runner.run({ model: "deep-sub", agent: "reviewer", prompt: "", cwd: "." });
  await expect(
    runner.run({ model: "security-paid", agent: "reviewer", prompt: "", cwd: "." }),
  ).rejects.toBeInstanceOf(RunFailure);
  complete = false;
  await expect(
    runner.run({ model: "deep-sub", agent: "verifier", prompt: "", cwd: "." }),
  ).rejects.toBeInstanceOf(RunFailure);
  expect(calls).toEqual(["gate-sub", "deep-sub"]);
});
