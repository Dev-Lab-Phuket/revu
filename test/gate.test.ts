import { expect, test } from "bun:test";
import { ConfigSchema } from "../src/config.ts";
import { aggregateRunCosts } from "../src/cost.ts";
import { toOutputStageCost } from "../src/output/protocol.ts";
import { matchingSecurityPaths } from "../src/profile.ts";
import { CodexTransportError } from "../src/runner/codex-raw-response.ts";
import { RunFailure, type Runner } from "../src/runner/runner.ts";
import { DecisionCoordinator } from "../src/stages/decision-coordinator.ts";
import {
  type GateFile,
  type GateStore,
  type GateVerdict,
  executeGate,
  gateFiles,
  gatePrompt,
  gatePromptHash,
  partialGate,
  planGate,
  runGate,
} from "../src/stages/gate.ts";
import type { RiskEntry } from "../src/types.ts";

const file = (overrides: Partial<GateFile> = {}): GateFile => {
  const changed_lines = overrides.changed_lines ?? ["x"];
  return {
    path: "a.ts",
    blob_id: "a".repeat(40),
    diff_hash: "d".repeat(64),
    classification: "source",
    added: 1,
    removed: 0,
    hunk_headers: ["@@"],
    changed_lines,
    total_changed_lines: changed_lines.length,
    truncated: changed_lines.length > 60,
    risk: [],
    rule_ids: [],
    security: false,
    open_finding: false,
    new_source: true,
    ...overrides,
  };
};

class Store implements GateStore {
  rows = new Map<string, GateVerdict>();

  key(input: Pick<GateVerdict, "repo" | "path" | "blob_id" | "model" | "prompt_hash" | "diff_hash">): string {
    return [input.repo, input.path, input.blob_id, input.model, input.prompt_hash, input.diff_hash].join("/");
  }

  lookupGateVerdict(
    input: Pick<GateVerdict, "repo" | "path" | "blob_id" | "model" | "prompt_hash" | "diff_hash">,
  ): GateVerdict | null {
    return this.rows.get(this.key(input)) ?? null;
  }

  upsertGateVerdict(input: GateVerdict): void {
    this.rows.set(this.key(input), input);
  }
}

class FakeRunner implements Runner {
  name = "fake";
  calls = 0;

  constructor(private readonly output: string | Error) {}

  async run() {
    this.calls++;
    if (this.output instanceof Error) throw this.output;
    return {
      text: this.output,
      tokens_est: 0,
      usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
      steps: 1,
    };
  }

  async check() {
    return { ok: true, detail: "" };
  }
}

const run = (runner: Runner, files = [file()], store: GateStore = new Store(), model = "m") =>
  runGate({
    mode: "on",
    profile: "standard",
    repo: "owner/repo",
    cwd: ".",
    model,
    files,
    runner,
    store,
    engineSignature: "engine",
  });

test("gate batch identity is deterministic and failures never trust lookalikes or response text", async () => {
  const store = new Store();
  const input = {
    mode: "on" as const,
    profile: "standard",
    repo: "owner/repo",
    model: "m",
    engineSignature: "engine",
    files: [file()],
    store,
  };
  const plan = await planGate(input);
  const ids: string[] = [];
  const unknown = Object.assign(new Error("SECRET BODY /private/account"), {
    code: "auth",
    status: 401,
    fatalCode: "auth",
  });
  unknown.cause = unknown;
  for (const output of [
    unknown,
    "SECRET malformed JSON",
    JSON.stringify([{ path: "a.ts", treatment: "full", reason: "ok" }]),
  ]) {
    const events: Parameters<NonNullable<Parameters<typeof executeGate>[1]["onBatchComplete"]>>[0][] = [];
    const result = await executeGate(plan, {
      ...input,
      cwd: ".",
      runner: new FakeRunner(output),
      onBatchComplete: (event) => events.push(event),
    });
    expect(events).toHaveLength(1);
    const event = events[0];
    if (!event) throw new Error("missing batch");
    ids.push(event.task_id);
    if (output === unknown || output === "SECRET malformed JSON") {
      expect(event.failure).toEqual({
        stage: "gate",
        task_id: event.task_id,
        model: "m",
        reason_code: output === unknown ? "runner_error" : "invalid_response",
      });
    } else expect(event.failure).toBeUndefined();
    expect(result.failure).toBeUndefined();
    expect(event.failed).toBe(output === unknown || output === "SECRET malformed JSON");
    expect(JSON.stringify({ result, events })).not.toContain("SECRET");
    expect(result.verdicts[0]?.treatment).toBe("full");
  }
  expect(new Set(ids).size).toBe(1);
  const changed = await planGate({ ...input, files: [file({ diff_hash: "different" })] });
  await executeGate(changed, {
    ...input,
    cwd: ".",
    runner: new FakeRunner("bad"),
    onBatchComplete: (event) => expect(event.task_id).not.toBe(ids[0]),
  });
});

test.each(["policy", "protocol", "redirect", "size", "http", "lookalike"] as const)(
  "gate retains safe terminal subcode without guessing policy origin (%s)",
  async (code) => {
    const cause =
      code === "lookalike"
        ? Object.assign(new Error("SECRET"), { name: "CodexTransportError", code: "auth", status: 401 })
        : new CodexTransportError(code, undefined, 502);
    cause.message = "SECRET BODY account /private/path";
    cause.cause = cause;
    const usage = { input: 7, cache_read: 3, cache_write: 0, output: 2, reasoning: 1, turns: 1 };
    const stopped = new RunFailure("SECRET", { usage, steps: 1, usageComplete: false }, cause, "policy");
    const input = {
      mode: "shadow" as const,
      profile: "standard",
      repo: "owner/repo",
      model: "m",
      engineSignature: "engine",
      files: [file()],
      store: new Store(),
    };
    const plan = await planGate(input);
    let batchFailure: unknown;
    const caught = await executeGate(plan, {
      ...input,
      cwd: ".",
      runner: new FakeRunner(stopped),
      onBatchComplete: (event) => {
        expect(event.failed).toBe(true);
        expect(event.usage).toEqual(usage);
        batchFailure = event.failure;
      },
    }).catch((error: unknown) => error);
    const result = partialGate(caught);
    expect(batchFailure).toEqual(result?.failure);
    expect(result?.failure).toEqual({
      stage: "gate",
      task_id: expect.stringMatching(/^gate:[0-9a-f]{64}$/),
      model: "m",
      reason_code: "runner_error",
      fatal_code: "policy",
      ...(code === "lookalike" ? {} : { transport_code: code, http_status: 502 }),
    });
    expect(result?.task_counts).toEqual({ planned: 1, completed: 1, successful: 0, failed: 1 });
    expect(
      JSON.stringify({ result, batchFailure, message: caught instanceof Error ? caught.message : "" }),
    ).not.toContain("SECRET");
  },
);

test.each(["success", "partial", "fatal", "unmeasured"] as const)(
  "gate batch progress retains only local attempts without losing prior costs (%s)",
  async (outcome) => {
    const files = Array.from({ length: 41 }, (_, index) => file({ path: `file-${index}.ts` }));
    const store = new Store();
    const usage = { input: 1_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
    let calls = 0;
    const runner: Runner = {
      name: "batch-accounting",
      check: async () => ({ ok: true, detail: "offline" }),
      run: async (options) => {
        calls++;
        const route =
          calls === 1
            ? { billing: "subscription" as const, endpoint: "codex" }
            : { billing: "api" as const, endpoint: "paid", fallback_from: "codex" };
        if (calls === 2 && outcome !== "success") {
          if (outcome === "unmeasured") throw new Error("no usage");
          throw new RunFailure(
            "batch stopped",
            { usage, steps: 1, usageComplete: true, ...route },
            undefined,
            outcome === "fatal" ? "exhausted" : undefined,
          );
        }
        const payload: { path: string }[] = JSON.parse(
          options.prompt.slice(options.prompt.lastIndexOf("\n\n") + 2),
        );
        return {
          text: JSON.stringify(payload.map(({ path }) => ({ path, treatment: "full", reason: "test" }))),
          usage,
          steps: 1,
          tokens_est: 7,
          usageComplete: true,
          ...route,
        };
      },
    };
    const input = { repo: "owner/repo", cwd: ".", model: "metered", runner, store };
    const plan = await planGate({
      ...input,
      mode: "on",
      profile: "standard",
      files,
      engineSignature: "engine",
    });
    expect(plan.batches).toHaveLength(2);
    const progress: Parameters<NonNullable<Parameters<typeof executeGate>[1]["onBatchComplete"]>>[0][] = [];
    let result: Awaited<ReturnType<typeof executeGate>> | undefined;
    try {
      result = await executeGate(plan, { ...input, onBatchComplete: (event) => progress.push(event) });
      expect(outcome).not.toBe("fatal");
    } catch (error) {
      expect(outcome).toBe("fatal");
      result = partialGate(error);
    }
    expect(progress).toHaveLength(2);
    const first = progress[0];
    const second = progress[1];
    expect(first).toMatchObject({
      usageComplete: true,
      attempt_costs: [{ usage, billing: "subscription", endpoint: "codex", usage_complete: true }],
    });
    expect(second?.attempt_costs).toHaveLength(1);
    expect(second?.usageComplete).toBe(outcome === "success");
    expect(second?.attempt_costs[0]).toMatchObject({ usage_complete: outcome === "success" });
    if (outcome !== "unmeasured")
      expect(second?.attempt_costs[0]).toMatchObject({
        usage,
        billing: "api",
        endpoint: "paid",
        fallback_from: "codex",
      });
    expect(result?.attempt_costs).toEqual(progress.flatMap((event) => event.attempt_costs));
    const prices = { metered: { input: 1, output: 1 } };
    const projected = progress.map((event) =>
      toOutputStageCost(
        {
          name: "gate",
          model: "metered",
          usage: event.usage,
          attempts: 1,
          usageComplete: event.usageComplete,
          attempt_costs: event.attempt_costs,
        },
        prices,
      ),
    );
    const totals = aggregateRunCosts([], {}, prices, [
      {
        name: "gate",
        model: "metered",
        usage: result?.usage ?? usage,
        attempts: 2,
        usageComplete: result?.usageComplete ?? false,
        attempt_costs: result?.attempt_costs,
      },
    ]);
    expect(totals.cost_usd).toBe(outcome === "unmeasured" ? 1 : 2);
    expect(totals.cost_usd).toBe(projected.reduce((sum, event) => sum + (event.cost_usd ?? 0), 0));
    expect(totals.stage_attempts).toEqual(projected.flatMap((event) => event.stage_attempts ?? []));
    // Terminal uncertainty taints touched components, not the already complete local batch event.
    expect(projected[0]?.cost_components?.subscription?.cost_complete).toBe(true);
    expect(totals.cost_components?.subscription).toEqual({
      cost_usd: 1,
      cost_complete: outcome === "success",
    });
    expect(totals.cost_complete).toBe(outcome === "success");
  },
);

test("gate uses bundled prompt and unavailable agent never runs", async () => {
  const prompt = await gatePrompt();
  expect(prompt).toContain("conservative review-routing classifier");
  expect(prompt).toContain("A file with truncated: true may not be skip.");
  expect(prompt).not.toContain("truncated: true requires full");
  expect(prompt).not.toContain("never choose skip or light");
  const runner = new FakeRunner("[]");
  const result = await runGate({
    mode: "on",
    profile: "standard",
    repo: "owner/repo",
    cwd: ".",
    model: "m",
    files: [file()],
    runner,
    store: new Store(),
    available: false,
  });
  expect(result.verdicts[0]?.treatment).toBe("full");
  expect(runner.calls).toBe(0);
});

test("gate floors bypass model", async () => {
  const highRisk: RiskEntry = {
    file: "a.ts",
    symbol: "",
    fan_in: -1,
    flows: [],
    has_test: "unknown",
    priority: "high",
  };
  for (const input of [
    file({ security: true }),
    file({ risk: [highRisk] }),
    file({ open_finding: true }),
    file({ added: 401 }),
    file({ added: 0, removed: 1 }),
    file({ changed_lines: ["x".repeat(60 * 1024)], total_changed_lines: 1, truncated: false }),
  ]) {
    const runner = new FakeRunner("[]");
    expect((await run(runner, [input])).verdicts[0]?.treatment).toBe("full");
    expect(runner.calls).toBe(0);
  }
});

test("gate truncates payloads without flooring them", async () => {
  const files = [
    file({ changed_lines: Array(61).fill("x"), total_changed_lines: 61, truncated: true }),
    file({ path: "b.ts", changed_lines: Array(400).fill("x"), total_changed_lines: 400, truncated: true }),
  ];
  const prompts: string[] = [];
  const runner: Runner = {
    name: "capture",
    async run(input) {
      prompts.push(input.prompt);
      return {
        text: '[{"path":"a.ts","treatment":"full","reason":"full"},{"path":"b.ts","treatment":"full","reason":"full"}]',
        tokens_est: 0,
        usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
        steps: 1,
      };
    },
    async check() {
      return { ok: true, detail: "" };
    },
  };
  expect((await run(runner, files)).planned).toBe(1);
  const prompt = prompts.at(0) ?? "";
  const payload = JSON.parse(prompt.slice(prompt.lastIndexOf("\n\n") + 2));
  expect(
    payload.map(
      ({
        total_changed_lines,
        truncated,
        changed_lines,
      }: {
        total_changed_lines: number;
        truncated: boolean;
        changed_lines: string[];
      }) => [total_changed_lines, truncated, changed_lines.length],
    ),
  ).toEqual([
    [61, true, 60],
    [400, true, 60],
  ]);
});

test("gate leaves 60-line payloads untruncated", () => {
  const item = file({ changed_lines: Array(60).fill("x"), total_changed_lines: 60, truncated: false });
  expect(item).toMatchObject({ total_changed_lines: 60, truncated: false });
  expect(item.changed_lines).toHaveLength(60);
});

test("gate floor inputs preserve security glob, added-file, and posted-finding floors", async () => {
  const paths = ["src/auth.ts", "src/new.ts", "src/old.ts"];
  const files = gateFiles({
    paths,
    hunks: [
      { file: "src/auth.ts", text: "@@ -1 +1 @@\n+auth", added_lines: [1] },
      {
        file: "src/new.ts",
        text: "@@ -0,0 +1,401 @@\n+new",
        added_lines: Array.from({ length: 401 }, (_, index) => index + 1),
      },
      { file: "src/old.ts", text: "@@ -1 +1 @@\n+old", added_lines: [1] },
    ],
    classifications: { "src/auth.ts": "source", "src/new.ts": "source", "src/old.ts": "source" },
    risk: [],
    rules: new Map(),
    securityPaths: matchingSecurityPaths(["src/auth.ts", "!src/old.ts"], paths),
    newFiles: new Set(["src/new.ts"]),
    openFindingPaths: new Set(["src/old.ts"]),
  });
  const runner = new FakeRunner("[]");
  const result = await run(runner, files);
  expect(result.verdicts.map((verdict) => verdict.reason)).toEqual([
    "security path",
    "new source >400 added lines",
    "open posted finding",
  ]);
  expect(runner.calls).toBe(0);
});

test("malformed, timeout, and error fail closed", async () => {
  for (const output of ["{}", new Error("timeout"), new Error("error")])
    expect((await run(new FakeRunner(output))).verdicts[0]?.treatment).toBe("full");
});

test("invalid model reasons fail closed without memo writes", async () => {
  for (const reason of ["", "line\nbreak", "é".repeat(61)]) {
    const result = await run(new FakeRunner(JSON.stringify([{ path: "a.ts", treatment: "skip", reason }])));
    expect(result.verdicts).toMatchObject([
      { path: "a.ts", treatment: "full", reason: "gate unavailable", source: "unavailable" },
    ]);
  }
});

test("memo reuses blob and invalidates model", async () => {
  const store = new Store();
  const first = new FakeRunner('[{"path":"a.ts","treatment":"skip","reason":"comment"}]');
  await run(first, [file()], store);
  const hit = new FakeRunner("[]");
  expect((await run(hit, [file()], store)).memo_hits).toBe(1);
  expect(hit.calls).toBe(0);
  const changed = new FakeRunner('[{"path":"a.ts","treatment":"full","reason":"changed"}]');
  expect((await run(changed, [file()], store, "other")).memo_hits).toBe(0);
  expect(changed.calls).toBe(1);
});

test("gate ignores memo read failures per file", async () => {
  const store: GateStore = {
    lookupGateVerdict: () => {
      throw new Error("memo read");
    },
    upsertGateVerdict: () => undefined,
  };
  const runner = new FakeRunner('[{"path":"a.ts","treatment":"skip","reason":"small"}]');
  const result = await run(runner, [file()], store);
  expect(result.verdicts).toMatchObject([{ path: "a.ts", treatment: "skip", source: "model" }]);
  expect(result.memo_hits).toBe(0);
  expect(result.diagnostics).toEqual(["Gate verdict memo not read: a.ts"]);
  expect(runner.calls).toBe(1);
});

test("gate read and runner failures remain unavailable with truthful accounting", async () => {
  const store: GateStore = {
    lookupGateVerdict: () => {
      throw new Error("memo read");
    },
    upsertGateVerdict: () => undefined,
  };
  const result = await run(new FakeRunner(new Error("runner failure")), [file()], store);
  expect(result.verdicts).toMatchObject([{ path: "a.ts", treatment: "full", source: "unavailable" }]);
  expect(result.memo_hits).toBe(0);
  expect(result.task_counts).toEqual({ planned: 1, completed: 1, successful: 0, failed: 1 });
  expect(result.diagnostics).toEqual(["Gate verdict memo not read: a.ts"]);
});

test("gate memo requires the installed engine signature", async () => {
  const store = new Store();
  const first = new FakeRunner('[{"path":"a.ts","treatment":"skip","reason":"small"}]');
  await run(first, [file()], store);
  const hit = new FakeRunner("[]");
  expect((await run(hit, [file()], store)).memo_hits).toBe(1);
  const changed = new FakeRunner('[{"path":"a.ts","treatment":"light","reason":"changed"}]');
  const miss = await runGate({
    mode: "on",
    profile: "standard",
    repo: "owner/repo",
    cwd: ".",
    model: "m",
    files: [file()],
    runner: changed,
    store,
    engineSignature: "changed",
  });
  expect(miss.memo_hits).toBe(0);
  expect(changed.calls).toBe(1);
  const unavailable: GateStore = {
    lookupGateVerdict: () => {
      throw new Error("memo read");
    },
    upsertGateVerdict: () => {
      throw new Error("memo write");
    },
  };
  const noSignature = new FakeRunner("[]");
  expect(
    (
      await runGate({
        mode: "on",
        profile: "standard",
        repo: "owner/repo",
        cwd: ".",
        model: "m",
        files: [file()],
        runner: noSignature,
        store: unavailable,
        engineSignature: null,
      })
    ).verdicts[0]?.source,
  ).toBe("unavailable");
  expect(noSignature.calls).toBe(0);
  const prompt = await gatePrompt();
  expect(gatePromptHash(prompt, "engine")).not.toBe(gatePromptHash(prompt, "changed"));
});

test("gate memo misses when same blob has a different scoped diff", async () => {
  const files = (text: string) =>
    gateFiles({
      paths: ["a.ts"],
      hunks: [{ file: "a.ts", text, added_lines: [1] }],
      classifications: { "a.ts": "source" },
      blobs: new Map([["a.ts", "a".repeat(40)]]),
      risk: [],
      rules: new Map(),
    });
  const store = new Store();
  await run(
    new FakeRunner('[{"path":"a.ts","treatment":"skip","reason":"partial"}]'),
    files("@@ -1 +1 @@\n+one"),
    store,
  );
  const full = new FakeRunner('[{"path":"a.ts","treatment":"full","reason":"full"}]');
  const result = await run(full, files("@@ -1 +1,2 @@\n+one\n+two"), store);
  expect(result.memo_hits).toBe(0);
  expect(full.calls).toBe(1);
});

test("shadow still decides and off does nothing", async () => {
  const runner = new FakeRunner('[{"path":"a.ts","treatment":"light","reason":"small"}]');
  const store = new Store();
  const shadow = await runGate({
    mode: "shadow",
    profile: "standard",
    repo: "owner/repo",
    cwd: ".",
    model: "m",
    engineSignature: "engine",
    files: [file()],
    runner,
    store,
  });
  expect(shadow.light).toBe(1);
  expect(
    (
      await runGate({
        mode: "off",
        profile: "standard",
        repo: "owner/repo",
        cwd: ".",
        model: "m",
        files: [file()],
        runner,
        store,
      })
    ).planned,
  ).toBe(0);
});

test("gate aggregates runner usage", async () => {
  const runner: Runner = {
    name: "usage",
    async run() {
      return {
        text: '[{"path":"a.ts","treatment":"skip","reason":"small"}]',
        tokens_est: 7,
        usage: { input: 3, cache_read: 2, cache_write: 1, output: 4, reasoning: 5, turns: 1 },
        steps: 1,
        usageComplete: true,
      };
    },
    async check() {
      return { ok: true, detail: "" };
    },
  };
  const result = await run(runner);
  expect(result.usage).toEqual({
    input: 3,
    cache_read: 2,
    cache_write: 1,
    output: 4,
    reasoning: 5,
    turns: 1,
  });
  expect(result.usageComplete).toBe(true);
  expect(result.tokens_est).toBe(7);
});

test("gate propagates reported cost only from actual complete calls", async () => {
  const result = (cost_reported?: number) => ({
    text: '[{"path":"a.ts","treatment":"skip","reason":"small"}]',
    tokens_est: 0,
    steps: 1,
    usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
    ...(cost_reported === undefined ? {} : { cost_reported }),
  });
  expect(
    (
      await run({
        name: "reported",
        run: async () => result(2),
        check: async () => ({ ok: true, detail: "" }),
      })
    ).cost_reported,
  ).toBe(2);
  expect(
    (await run({ name: "missing", run: async () => result(), check: async () => ({ ok: true, detail: "" }) }))
      .cost_reported,
  ).toBeUndefined();
  expect(
    (
      await run({
        name: "partial",
        run: async () => {
          throw new RunFailure("partial", { usage: result().usage, steps: 0, cost_reported: 3 });
        },
        check: async () => ({ ok: true, detail: "" }),
      })
    ).cost_reported,
  ).toBe(3);
  expect((await run(new FakeRunner(new Error("missing")))).cost_reported).toBeUndefined();
});

test("gate planning counts batches without calling runner", async () => {
  const runner = new FakeRunner("[]");
  const plan = await planGate({
    mode: "on",
    profile: "standard",
    repo: "owner/repo",
    model: "m",
    engineSignature: "engine",
    files: [file()],
    store: new Store(),
  });
  expect(plan.planned).toBe(1);
  expect(plan.usage.turns).toBe(0);
  expect(plan.tokens_est).toBe(0);
  expect(runner.calls).toBe(0);
});

test("gate keeps normal files in bounded batches", async () => {
  const plan = await planGate({
    mode: "on",
    profile: "standard",
    repo: "owner/repo",
    model: "m",
    engineSignature: "engine",
    files: Array.from({ length: 41 }, (_, index) => file({ path: `file-${index}.ts` })),
    store: new Store(),
  });
  expect(plan.planned).toBe(2);
  expect(plan.batches.map((batch) => batch.length)).toEqual([40, 1]);
});

test("gate batches account for rendered payload framing", async () => {
  const prompt = await gatePrompt();
  const renderBytes = (items: GateFile[]) =>
    Buffer.byteLength(
      `${prompt.trim()}\n\n${JSON.stringify(
        items.map((item) => ({
          path: item.path,
          classification: item.classification,
          added: item.added,
          removed: item.removed,
          changed_line_count: item.total_changed_lines,
          total_changed_lines: item.total_changed_lines,
          truncated: item.truncated,
          hunk_headers: item.hunk_headers,
          changed_lines: item.changed_lines.slice(0, 60),
          risk: item.risk,
          rule_ids: item.rule_ids,
        })),
      )}`,
    );
  const first = file({ path: "first.ts", changed_lines: ["x"] });
  const candidate = (length: number) => file({ path: "second.ts", changed_lines: ["x".repeat(length)] });
  let low = 0;
  let high = 60 * 1024;
  while (low < high) {
    const length = Math.ceil((low + high) / 2);
    if (renderBytes([first, candidate(length)]) <= 60 * 1024) low = length;
    else high = length - 1;
  }
  const boundary = candidate(low);
  const second = candidate(low + 1);
  expect(renderBytes([first, boundary])).toBe(60 * 1024);
  expect(renderBytes([first, second])).toBe(60 * 1024 + 1);

  const plan = await planGate({
    mode: "on",
    profile: "standard",
    repo: "owner/repo",
    model: "m",
    engineSignature: "engine",
    files: [first, second],
    store: new Store(),
  });
  const prompts: string[] = [];
  const runner: Runner = {
    name: "capture",
    async run(input) {
      prompts.push(input.prompt);
      const batch = plan.batches[prompts.length - 1] ?? [];
      return {
        text: JSON.stringify(batch.map(({ path }) => ({ path, treatment: "full", reason: "fallback" }))),
        tokens_est: 0,
        usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
        steps: 1,
      };
    },
    async check() {
      return { ok: true, detail: "" };
    },
  };
  await executeGate(plan, { repo: "owner/repo", cwd: ".", model: "m", runner, store: new Store() });
  expect(plan.batches.map((batch) => batch.length)).toEqual([1, 1]);
  expect(prompts).toHaveLength(2);
  expect(prompts.every((value) => Buffer.byteLength(value) <= 60 * 1024)).toBe(true);
});

test("gate sums estimates across executed batches only", async () => {
  let calls = 0;
  const runner: Runner = {
    name: "estimates",
    async run() {
      calls++;
      return {
        text: JSON.stringify([
          { path: calls === 1 ? "file-0.ts" : "file-40.ts", treatment: "skip", reason: "small" },
        ]),
        tokens_est: calls,
        usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
        steps: 1,
      };
    },
    async check() {
      return { ok: true, detail: "" };
    },
  };
  const result = await run(
    runner,
    Array.from({ length: 41 }, (_, index) => file({ path: `file-${index}.ts` })),
  );
  expect(result.tokens_est).toBe(3);
  expect(result.task_counts).toEqual({ planned: 2, completed: 2, successful: 1, failed: 1 });
});

test("gate failure and abort retain completed batch usage", async () => {
  const usage = { input: 3, cache_read: 2, cache_write: 1, output: 4, reasoning: 5, turns: 1 };
  const controller = new AbortController();
  const batches: Parameters<NonNullable<Parameters<typeof executeGate>[1]["onBatchComplete"]>>[0][] = [];
  const runner: Runner = {
    name: "partial",
    async run() {
      controller.abort(new Error("aborted"));
      throw new RunFailure("aborted", { usage, steps: 1, usageComplete: false });
    },
    async check() {
      return { ok: true, detail: "" };
    },
  };
  const files = Array.from({ length: 41 }, (_, index) => file({ path: `file-${index}.ts` }));
  const plan = await planGate({
    mode: "on",
    profile: "standard",
    repo: "owner/repo",
    model: "m",
    engineSignature: "engine",
    files,
    store: new Store(),
  });
  const result = await executeGate(plan, {
    repo: "owner/repo",
    cwd: ".",
    model: "m",
    runner,
    store: new Store(),
    signal: controller.signal,
    onBatchComplete: (event) => batches.push(event),
  });
  expect(result.planned).toBe(2);
  expect(result.task_counts).toEqual({ planned: 2, completed: 1, successful: 0, failed: 1 });
  expect(result.usage).toEqual(usage);
  expect(result.usageComplete).toBe(false);
  expect(result.tokens_est).toBe(0);
  expect(batches).toEqual([
    {
      index: 1,
      total: 2,
      task_id: expect.stringMatching(/^gate:[0-9a-f]{64}$/),
      failed: true,
      failure: {
        stage: "gate",
        task_id: expect.stringMatching(/^gate:[0-9a-f]{64}$/),
        model: "m",
        reason_code: "aborted",
      },
      usage,
      tokens_est: 0,
      usageComplete: false,
      attempt_costs: [{ usage, usage_complete: false }],
    },
  ]);
});

function decision(
  answer: { full: number; light: number; skip: number },
  mode: "shadow" | "active" = "active",
  calibrated = true,
) {
  const labels: string[] = [];
  let calls = 0;
  let rows = 0;
  let used = 0;
  const coordinator = new DecisionCoordinator({
    client: {
      model: "m",
      decide: async () => {
        calls++;
        return { answers: { gate: { probs: answer } }, latency_ms: 1 };
      },
    },
    config: ConfigSchema.parse({ decisions: { backend: "laya-http", gate: { mode } } }).decisions,
    calibration: calibrated
      ? [
          {
            model: "m",
            question: "gate",
            options: ["full", "light", "skip"],
            instructions_version: "2",
            temperature: 1,
          },
        ]
      : [],
    recorder: {
      insertDecision: () => {
        rows++;
        return "row";
      },
      markDecisionUsed: () => {
        used++;
        return true;
      },
      labelDecision: ({ label, label_source }) => {
        labels.push([label_source, label].join(":"));
        return true;
      },
    },
    repo: "owner/repo",
  });
  return {
    coordinator,
    labels,
    get calls() {
      return calls;
    },
    get rows() {
      return rows;
    },
    get used() {
      return used;
    },
  };
}

test("active decision replaces LLM gate without memo or accounting", async () => {
  const runner = new FakeRunner("[]");
  const store = new Store();
  const laya = decision({ full: 0.02, light: 0.03, skip: 0.95 });
  const result = await runGate({
    mode: "off",
    profile: "standard",
    repo: "owner/repo",
    cwd: ".",
    model: "m",
    files: [file()],
    runner,
    store,
    decision: laya.coordinator,
    decisionThreshold: 0.9,
  });
  expect(result).toMatchObject({
    planned: 0,
    usage: { turns: 0 },
    verdicts: [{ treatment: "skip", source: "decision" }],
  });
  expect(runner.calls).toBe(0);
  expect(store.rows.size).toBe(0);
  expect(laya.used).toBe(1);
});

test("gate decision ties fall through while a unique top choice remains active", async () => {
  const tied = decision({ skip: 0.5, full: 0.5, light: 0 });
  const fallback = await runGate({
    mode: "on",
    profile: "standard",
    repo: "owner/repo",
    cwd: ".",
    model: "m",
    engineSignature: "engine",
    files: [file()],
    runner: new FakeRunner('[{"path":"a.ts","treatment":"full","reason":"fallback"}]'),
    store: new Store(),
    decision: tied.coordinator,
    decisionThreshold: 0.5,
  });
  expect(fallback.verdicts).toMatchObject([{ treatment: "full", source: "model" }]);
  expect(tied.used).toBe(0);

  const unique = decision({ skip: 0.6, full: 0.4, light: 0 });
  const selected = await runGate({
    mode: "off",
    profile: "standard",
    repo: "owner/repo",
    cwd: ".",
    model: "m",
    files: [file()],
    runner: new FakeRunner("[]"),
    store: new Store(),
    decision: unique.coordinator,
    decisionThreshold: 0.5,
  });
  expect(selected.verdicts).toMatchObject([{ treatment: "skip", source: "decision" }]);
  expect(unique.used).toBe(1);
});

test("active memo hits bypass decisions while shadow memo hits label their decision", async () => {
  const store = new Store();
  const promptHash = gatePromptHash(await gatePrompt(), "engine");
  store.upsertGateVerdict({
    repo: "owner/repo",
    path: "a.ts",
    blob_id: "a".repeat(40),
    model: "m",
    prompt_hash: promptHash,
    diff_hash: "d".repeat(64),
    treatment: "light",
    reason: "memo",
    source: "model",
    decided_at: "2026-01-01T00:00:00.000Z",
  });
  const active = decision({ full: 0.1, light: 0.1, skip: 0.8 });
  const activeMemo = await runGate({
    mode: "on",
    profile: "standard",
    repo: "owner/repo",
    cwd: ".",
    model: "m",
    engineSignature: "engine",
    files: [file()],
    runner: new FakeRunner("[]"),
    store,
    decision: active.coordinator,
  });
  expect(activeMemo.verdicts[0]).toMatchObject({ treatment: "light", source: "memo" });
  expect([active.calls, active.rows, active.labels]).toEqual([0, 0, []]);

  const shadow = decision({ full: 0.1, light: 0.1, skip: 0.8 }, "active", false);
  const memo = await runGate({
    mode: "on",
    profile: "standard",
    repo: "owner/repo",
    cwd: ".",
    model: "m",
    engineSignature: "engine",
    files: [file()],
    runner: new FakeRunner("[]"),
    store,
    decision: shadow.coordinator,
  });
  expect(memo.verdicts[0]).toMatchObject({ treatment: "light", source: "memo" });
  expect([shadow.calls, shadow.rows, shadow.labels]).toEqual([1, 1, ["memo:light"]]);

  const fallback = await runGate({
    mode: "on",
    profile: "standard",
    repo: "owner/repo",
    cwd: ".",
    model: "m",
    engineSignature: "engine",
    files: [file({ blob_id: undefined })],
    runner: new FakeRunner('[{"path":"a.ts","treatment":"light","reason":"teacher"}]'),
    store,
    decision: active.coordinator,
    decisionThreshold: 0.9,
  });
  expect(fallback.verdicts[0]).toMatchObject({ treatment: "light", source: "model" });
  expect(active.labels).toEqual(["model:light"]);
});

test("gate floors bypass memo lookup and active decisions", async () => {
  const store = new Store();
  let lookups = 0;
  const lookup = store.lookupGateVerdict.bind(store);
  store.lookupGateVerdict = (input) => {
    lookups++;
    return lookup(input);
  };
  const laya = decision({ full: 0.02, light: 0.03, skip: 0.95 });
  const runner = new FakeRunner("[]");
  const result = await runGate({
    mode: "on",
    profile: "standard",
    repo: "owner/repo",
    cwd: ".",
    model: "m",
    engineSignature: "engine",
    files: [file({ security: true })],
    runner,
    store,
    decision: laya.coordinator,
  });
  expect(result.verdicts[0]).toMatchObject({ source: "floor", treatment: "full" });
  expect([lookups, laya.calls, laya.rows, runner.calls]).toEqual([0, 0, 0, 0]);
});

test("gate preserves verdict and accounting when memo persistence fails", async () => {
  const store = new Store();
  store.upsertGateVerdict = () => {
    throw new Error("secret database detail");
  };
  const runner = new FakeRunner('[{"path":"a.ts","treatment":"light","reason":"small"}]');
  const result = await run(runner, [file()], store);
  expect(result).toMatchObject({
    verdicts: [{ path: "a.ts", treatment: "light", source: "model" }],
    task_counts: { planned: 1, completed: 1, successful: 1, failed: 0 },
  });
  expect(result.diagnostics).toEqual(["Gate verdict memo not persisted: a.ts"]);
  expect(runner.calls).toBe(1);
});

test("gate discards late cancelled runner rows while retaining usage", async () => {
  const controller = new AbortController();
  const store = new Store();
  const laya = decision({ full: 0.4, light: 0.3, skip: 0.3 });
  const runner: Runner = {
    name: "late-cancel",
    async run() {
      controller.abort();
      return {
        text: '[{"path":"a.ts","treatment":"skip","reason":"small"}]',
        tokens_est: 7,
        usage: { input: 2, cache_read: 3, cache_write: 4, output: 5, reasoning: 6, turns: 1 },
        steps: 1,
      };
    },
    async check() {
      return { ok: true, detail: "" };
    },
  };
  const result = await runGate({
    mode: "on",
    profile: "standard",
    repo: "owner/repo",
    cwd: ".",
    model: "m",
    engineSignature: "engine",
    files: [file()],
    runner,
    store,
    decision: laya.coordinator,
    signal: controller.signal,
  });

  expect(result).toMatchObject({
    verdicts: [{ path: "a.ts", treatment: "full", reason: "gate unavailable", source: "unavailable" }],
    task_counts: { planned: 1, completed: 1, successful: 0, failed: 1 },
    usage: { input: 2, cache_read: 3, cache_write: 4, output: 5, reasoning: 6, turns: 1 },
    tokens_est: 7,
    usageComplete: false,
  });
  expect(store.rows.size).toBe(0);
  expect(laya.labels).toEqual([]);
});

test("gate discards incomplete-usage model rows while retaining usage", async () => {
  const store = new Store();
  const laya = decision({ full: 0.4, light: 0.3, skip: 0.3 });
  const usage = { input: 2, cache_read: 3, cache_write: 4, output: 5, reasoning: 6, turns: 1 };
  const runner: Runner = {
    name: "incomplete-usage",
    async run() {
      return {
        text: '[{"path":"a.ts","treatment":"skip","reason":"small"}]',
        tokens_est: 7,
        usage,
        steps: 1,
        usageComplete: false,
      };
    },
    async check() {
      return { ok: true, detail: "" };
    },
  };

  const result = await runGate({
    mode: "on",
    profile: "standard",
    repo: "owner/repo",
    cwd: ".",
    model: "m",
    engineSignature: "engine",
    files: [file()],
    runner,
    store,
    decision: laya.coordinator,
  });

  expect(result).toMatchObject({
    verdicts: [{ path: "a.ts", treatment: "full", reason: "gate unavailable", source: "unavailable" }],
    task_counts: { planned: 1, completed: 1, successful: 0, failed: 1 },
    usage,
    tokens_est: 7,
    usageComplete: false,
  });
  expect(store.rows.size).toBe(0);
  expect(laya.labels).toEqual([]);
});

test("gate cancellation reaches in-flight decisions and fails remaining files closed", async () => {
  const controller = new AbortController();
  let decisionCalls = 0;
  let receivedSignal: AbortSignal | undefined;
  const coordinator = new DecisionCoordinator({
    client: {
      model: "m",
      decide: async (_state, _questions, signal) => {
        decisionCalls++;
        receivedSignal = signal;
        controller.abort();
        throw new Error("aborted");
      },
    },
    config: ConfigSchema.parse({ decisions: { backend: "laya-http", gate: { mode: "active" } } }).decisions,
    calibration: [
      {
        model: "m",
        question: "gate",
        options: ["full", "light", "skip"],
        instructions_version: "1",
        temperature: 1,
      },
    ],
    repo: "owner/repo",
  });
  const runner = new FakeRunner("[]");
  const result = await runGate({
    mode: "on",
    profile: "standard",
    repo: "owner/repo",
    cwd: ".",
    model: "m",
    engineSignature: "engine",
    files: [file(), file({ path: "b.ts", blob_id: "b".repeat(40) })],
    runner,
    store: new Store(),
    decision: coordinator,
    signal: controller.signal,
  });

  expect(receivedSignal).toBe(controller.signal);
  expect(decisionCalls).toBe(1);
  expect(runner.calls).toBe(0);
  expect(result).toMatchObject({
    planned: 0,
    task_counts: { planned: 0, completed: 0, successful: 0, failed: 0 },
    usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
    usageComplete: false,
    verdicts: [
      { path: "a.ts", treatment: "full", reason: "gate unavailable", source: "unavailable" },
      { path: "b.ts", treatment: "full", reason: "gate unavailable", source: "unavailable" },
    ],
  });
});

test("truncated model skip upgrades while light persists", async () => {
  const store = new Store();
  const files = [
    file({ changed_lines: Array(61).fill("a"), total_changed_lines: 61, truncated: true }),
    file({
      path: "b.ts",
      blob_id: "b".repeat(40),
      changed_lines: Array(61).fill("b"),
      total_changed_lines: 61,
      truncated: true,
    }),
    file({ path: "c.ts", blob_id: "c".repeat(40) }),
  ];
  const laya = decision({ full: 0.1, light: 0.1, skip: 0.8 });
  const result = await runGate({
    mode: "on",
    profile: "standard",
    repo: "owner/repo",
    cwd: ".",
    model: "m",
    files,
    runner: new FakeRunner(
      '[{"path":"a.ts","treatment":"skip","reason":"small"},{"path":"b.ts","treatment":"light","reason":"small"},{"path":"c.ts","treatment":"skip","reason":"small"}]',
    ),
    store,
    engineSignature: "engine",
    decision: laya.coordinator,
  });
  expect(result.verdicts).toMatchObject([
    { path: "a.ts", treatment: "full", reason: "skip not allowed on truncated diff", source: "model" },
    { path: "b.ts", treatment: "light", source: "model" },
    { path: "c.ts", treatment: "skip", source: "model" },
  ]);
  expect([...store.rows.values()].map(({ treatment }) => treatment).sort()).toEqual([
    "full",
    "light",
    "skip",
  ]);
  expect(laya.labels).toEqual(["model:full", "model:light", "model:skip"]);
});

test("truncated Laya skip falls through while light and full remain active", async () => {
  const truncated = file({ changed_lines: Array(61).fill("x"), total_changed_lines: 61, truncated: true });
  const skipped = decision({ full: 0.01, light: 0.04, skip: 0.95 });
  const fallback = await runGate({
    mode: "on",
    profile: "standard",
    repo: "owner/repo",
    cwd: ".",
    model: "m",
    files: [truncated],
    runner: new FakeRunner('[{"path":"a.ts","treatment":"full","reason":"fallback"}]'),
    store: new Store(),
    engineSignature: "engine",
    decision: skipped.coordinator,
  });
  expect(fallback.verdicts[0]).toMatchObject({ treatment: "full", source: "model" });
  expect(skipped.used).toBe(0);

  for (const answer of [
    { full: 0.01, light: 0.95, skip: 0.04 },
    { full: 0.95, light: 0.04, skip: 0.01 },
  ]) {
    const laya = decision(answer);
    const result = await runGate({
      mode: "off",
      profile: "standard",
      repo: "owner/repo",
      cwd: ".",
      model: "m",
      files: [truncated],
      runner: new FakeRunner("[]"),
      store: new Store(),
      decision: laya.coordinator,
    });
    expect(result.verdicts[0]).toMatchObject({
      treatment: answer.light > answer.full ? "light" : "full",
      source: "decision",
    });
    expect(laya.used).toBe(1);
  }
});

test("truncated memo reconciles in active and shadow modes", async () => {
  const truncated = file({ changed_lines: Array(61).fill("x"), total_changed_lines: 61, truncated: true });
  const prompt_hash = gatePromptHash(await gatePrompt(), "engine");
  const seed = (store: Store) =>
    store.upsertGateVerdict({
      repo: "owner/repo",
      path: "a.ts",
      blob_id: "a".repeat(40),
      model: "m",
      prompt_hash,
      diff_hash: truncated.diff_hash,
      treatment: "light",
      reason: "stale",
      source: "model",
      decided_at: "2026-01-01T00:00:00.000Z",
    });
  const activeStore = new Store();
  seed(activeStore);
  const active = decision({ full: 0.1, light: 0.1, skip: 0.8 });
  const activeResult = await runGate({
    mode: "on",
    profile: "standard",
    repo: "owner/repo",
    cwd: ".",
    model: "m",
    files: [truncated],
    runner: new FakeRunner("[]"),
    store: activeStore,
    engineSignature: "engine",
    decision: active.coordinator,
  });
  expect(activeResult.verdicts[0]).toMatchObject({ treatment: "light", source: "memo" });
  expect([active.calls, active.labels]).toEqual([0, []]);
  expect([...activeStore.rows.values()][0]?.treatment).toBe("light");

  const shadowStore = new Store();
  seed(shadowStore);
  const shadow = decision({ full: 0.1, light: 0.1, skip: 0.8 }, "shadow");
  const shadowResult = await runGate({
    mode: "on",
    profile: "standard",
    repo: "owner/repo",
    cwd: ".",
    model: "m",
    files: [truncated],
    runner: new FakeRunner("[]"),
    store: shadowStore,
    engineSignature: "engine",
    decision: shadow.coordinator,
  });
  expect(shadowResult.verdicts[0]).toMatchObject({ treatment: "light", source: "memo" });
  expect([shadow.calls, shadow.labels]).toEqual([1, ["memo:light"]]);
  expect([...shadowStore.rows.values()][0]?.treatment).toBe("light");
});
