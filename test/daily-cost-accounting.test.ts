import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { StateDb } from "../src/state/db.ts";

const repo = "owner/repo";
const today = "2026-10-15T12:00:00.000Z";
const input = { repo, now: today };

for (const billing of ["api", "unknown", "mixed"] as const) {
  test(`historical incomplete aggregate preserves ${billing} uncertainty despite complete component flags`, async () => {
    const state = await StateDb.open(":memory:");
    try {
      state.startRun({ id: "legacy", repo, mode: "branch", started_at: today });
      state.finishRun("legacy", {
        cost_usd: 2,
        cost_complete: false,
        cost_components:
          billing === "mixed"
            ? {
                api: { cost_usd: 1, cost_complete: true },
                subscription: { cost_usd: 1, cost_complete: true },
              }
            : { [billing]: { cost_usd: 2, cost_complete: true } },
      });
      expect(state.dailyRunCostAccounting(input)).toEqual({
        cost_usd: billing === "mixed" ? 1 : 2,
        cost_complete: false,
      });
    } finally {
      state.close();
    }
  });
}

test("daily dollar accounting excludes notional subscription and fails closed on mixed unknown API", async () => {
  const state = await StateDb.open(":memory:");
  try {
    state.startRun({ id: "subscription", repo, mode: "branch", started_at: today });
    state.finishRun("subscription", {
      cost_usd: 100,
      cost_complete: false,
      cost_components: { subscription: { cost_usd: 100, cost_complete: false } },
    });
    expect(state.dailyRunCostAccounting(input)).toEqual({ cost_usd: 0, cost_complete: true });
    state.startRun({ id: "mixed", repo, mode: "branch", started_at: today });
    state.finishRun("mixed", {
      cost_usd: 52,
      cost_complete: false,
      cost_components: {
        subscription: { cost_usd: 50, cost_complete: false },
        api: { cost_usd: 2, cost_complete: false },
      },
    });
    expect(state.dailyRunCostAccounting(input)).toEqual({ cost_usd: 2, cost_complete: false });
  } finally {
    state.close();
  }
});

test("daily accounting starts complete zero and keeps explicitly complete zero/cache-only runs complete", async () => {
  const state = await StateDb.open(":memory:");
  try {
    expect(state.dailyRunCostAccounting(input)).toEqual({ cost_usd: 0, cost_complete: true });
    for (const id of ["zero", "cached"]) {
      state.startRun({ id, repo, mode: "branch", started_at: today });
      state.finishRun(id, { cost_usd: 0, cost_complete: true, chunks_reused: id === "cached" ? 1 : 0 });
    }
    expect(state.dailyRunCostAccounting(input)).toEqual({ cost_usd: 0, cost_complete: true });
    expect(state.dailyRunCost(input)).toBe(0);
  } finally {
    state.close();
  }
});

test("daily accounting preserves a mixed lower bound without double counting components", async () => {
  const state = await StateDb.open(":memory:");
  try {
    state.startRun({ id: "unknown", repo, mode: "branch", started_at: today });
    state.finishRun("unknown", {
      cost_usd: 0,
      cost_complete: false,
      cost_components: { subscription: { cost_usd: 0, cost_complete: false } },
    });
    expect(state.dailyRunCostAccounting(input)).toEqual({ cost_usd: 0, cost_complete: true });
    state.startRun({ id: "api", repo, mode: "pr", started_at: today });
    state.finishRun("api", {
      cost_usd: 1.25,
      cost_complete: true,
      cost_components: { api: { cost_usd: 1.25, cost_complete: true } },
    });
    state.startRun({ id: "partial-spend", repo, mode: "branch", started_at: today });
    state.finishRun("partial-spend", { cost_usd: 0.5, cost_complete: false, status: "partial" });
    expect(state.dailyRunCostAccounting(input)).toEqual({ cost_usd: 1.75, cost_complete: false });
    expect(state.dailyRunCost(input)).toBe(1.75);
  } finally {
    state.close();
  }
});

for (const status of ["completed", "failed", "partial", "aborted", "running"] as const) {
  for (const cost_usd of [undefined, 0, 0.25]) {
    test(`daily accounting includes ${status} unavailable/incomplete cost ${cost_usd}`, async () => {
      const state = await StateDb.open(":memory:");
      try {
        // Defaults deliberately look idle: zero tokens, no instances or completed tasks.
        state.startRun({
          id: "ambiguous",
          repo,
          mode: "branch",
          started_at: today,
          ...(cost_usd === undefined ? {} : { cost_usd }),
        });
        if (status === "aborted") state.abortRun("ambiguous");
        else if (status !== "running") state.finishRun("ambiguous", { status });
        expect(state.dailyRunCostAccounting(input)).toEqual({
          cost_usd: cost_usd ?? 0,
          cost_complete: false,
        });
        expect(state.dailyRunCost(input)).toBe(cost_usd ?? 0);
      } finally {
        state.close();
      }
    });
  }
}

test("null amounts remain unavailable even with a legacy complete flag", async () => {
  const state = await StateDb.open(":memory:");
  try {
    state.startRun({ id: "legacy", repo, mode: "branch", started_at: today, cost_complete: true });
    state.finishRun("legacy");
    expect(state.dailyRunCostAccounting(input)).toEqual({ cost_usd: 0, cost_complete: false });
  } finally {
    state.close();
  }
});

test("daily accounting normalizes repositories, resets at UTC midnight and includes only recorded command amounts", async () => {
  const state = await StateDb.open(":memory:");
  const raw = (state as unknown as { db: Database }).db;
  const receipt = (comment_id: string, command = "fix", commandRepo = repo) => ({
    repo: commandRepo,
    pr: 1,
    comment_id,
    command,
    actor: "octo",
    target_head: "a".repeat(40),
    body_digest: "b".repeat(64),
    created_at: today,
    claim_token: `token-${comment_id}`,
  });
  try {
    state.startRun({ id: "yesterday", repo, mode: "branch", started_at: "2026-10-14T23:59:59.999Z" });
    state.startRun({ id: "other", repo: "other/repo", mode: "branch", started_at: today });
    state.startRun({
      id: "midnight",
      repo: "OWNER/REPO",
      mode: "branch",
      started_at: "2026-10-15T00:00:00.000Z",
    });
    state.finishRun("midnight", { cost_usd: 1.25, cost_complete: true });
    for (const [id, commandRepo, at, amount] of [
      ["recorded", repo, today, 0.75],
      ["zero", repo, today, 0],
      ["old", repo, "2026-10-14T23:59:59.999Z", 4],
      ["other", "other/repo", today, 8],
    ] as const) {
      expect(state.claimPrCommand(receipt(id, "fix", commandRepo))).toBe(true);
      expect(state.recordPrCommandCost({ repo: commandRepo, pr: 1, comment_id: id, cost_usd: amount })).toBe(
        true,
      );
      raw.run("UPDATE pr_commands SET cost_at = ? WHERE repo = ? AND comment_id = ?", [at, commandRepo, id]);
    }
    expect(state.claimPrCommand(receipt("pending-fix"))).toBe(true);
    expect(state.claimPrCommand(receipt("pending-review", "review"))).toBe(true);
    const normalized = { ...input, repo: "OWNER/REPO" };
    expect(state.dailyRunCostAccounting(normalized)).toEqual({ cost_usd: 2, cost_complete: true });
    expect(state.dailyRunCost(normalized)).toBe(2);
    expect(state.dailyRunCostAccounting({ repo, now: "2026-10-16T00:00:00.000Z" })).toEqual({
      cost_usd: 0,
      cost_complete: true,
    });
    expect(state.dailyRunCostAccounting({ repo, now: "2026-10-14T00:00:00.000Z" })).toEqual({
      cost_usd: 6,
      cost_complete: false,
    });
  } finally {
    state.close();
  }
});
