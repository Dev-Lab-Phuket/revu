import { expect, test } from "bun:test";
import { type TuiLearningAdapterDeps, createTuiLearningCallbacks } from "../src/cli/tui-learnings.ts";
import { learningRecordHash } from "../src/memory/learnings.ts";
import { promotionPreviewLines } from "../src/tui/learnings.ts";
import type { Learning } from "../src/types.ts";

const learning: Learning = {
  id: "L-0001",
  kind: "preference",
  scope: "path",
  pattern: "src/**",
  statement: "Prefer direct code",
  source: { pr: 0, thread: "tui:action-1", author: "matt", origin: "tui" },
  hits: 0,
  last_hit: null,
  created: "2026-09-06T00:00:00.000Z",
};

const preview = {
  id: learning.id,
  learningHash: learningRecordHash(learning),
  targetPath: "/repo/.revu.yaml",
  targetHash: "target-hash",
  targetExists: false,
  text: "reviews: {}\n",
  diff: "--- before\n+++ after",
};

function fixture(overrides: Partial<TuiLearningAdapterDeps> = {}) {
  const calls: Array<{ name: string; value?: unknown }> = [];
  const deps: TuiLearningAdapterDeps = {
    store: {
      async list() {
        calls.push({ name: "list" });
        return [learning];
      },
      async updateIfUnchanged(...value: unknown[]) {
        calls.push({ name: "edit", value });
        return true;
      },
      async removeIfUnchanged(...value: unknown[]) {
        calls.push({ name: "remove", value });
        return true;
      },
    } as never,
    async previewPromotion(id) {
      calls.push({ name: "preview", value: id });
      return preview;
    },
    async applyPromotion(value) {
      calls.push({ name: "apply", value });
      return { exitCode: 0 };
    },
    async assessConflicts() {
      calls.push({ name: "conflicts" });
      return { status: "ok", conflicts: [] };
    },
    ...overrides,
  };
  return { calls, callbacks: createTuiLearningCallbacks(deps) };
}

test("lists learning hashes and labels TUI origin locally", async () => {
  const { callbacks, calls } = fixture();
  expect(await callbacks.list()).toEqual([
    { learning, recordHash: learningRecordHash(learning), sourceLabel: "local TUI" },
  ]);
  expect(calls).toEqual([{ name: "list" }]);
});

test("forwards guarded statement/scope edits and removals", async () => {
  const { callbacks, calls } = fixture();
  expect(
    await callbacks.edit({
      id: learning.id,
      expectedRecordHash: "old-hash",
      fields: { statement: "Updated", scope: "repo", pattern: "**" },
    }),
  ).toEqual({ status: "committed" });
  expect(
    await callbacks.remove({
      id: learning.id,
      expectedSourceThread: "tui:action-1",
      expectedRecordHash: "old-hash",
    }),
  ).toEqual({ status: "committed" });
  expect(calls).toEqual([
    {
      name: "edit",
      value: [learning.id, "old-hash", { statement: "Updated", scope: "repo", pattern: "**" }],
    },
    { name: "remove", value: [learning.id, "tui:action-1", "old-hash"] },
  ]);
});

test("maps stale edit and remove guards to conflicts without success", async () => {
  const { callbacks } = fixture({
    store: {
      async list() {
        return [];
      },
      async updateIfUnchanged() {
        return false;
      },
      async removeIfUnchanged() {
        return false;
      },
    } as never,
  });
  expect(
    await callbacks.edit({
      id: learning.id,
      expectedRecordHash: "stale",
      fields: { statement: "x", scope: "path", pattern: "src/**" },
    }),
  ).toEqual({
    status: "conflict",
    message: "learning changed; refresh and retry",
  });
  expect(
    await callbacks.remove({
      id: learning.id,
      expectedSourceThread: "tui:action-1",
      expectedRecordHash: "stale",
    }),
  ).toEqual({ status: "conflict", message: "learning changed; refresh and retry" });
});

test("forwards preview and confirmed promotion with its target hash", async () => {
  const { callbacks, calls } = fixture();
  expect(await callbacks.previewPromotion(learning.id)).toEqual(preview);
  expect(await callbacks.applyConfirmedPromotion({ preview, confirmed: true })).toEqual({
    status: "committed",
  });
  expect(calls).toEqual([
    { name: "preview", value: learning.id },
    { name: "apply", value: preview },
  ]);
});

test("requires confirmation and maps stale promotion to conflict", async () => {
  const stale = fixture({
    async applyPromotion() {
      throw new Error("promotion target changed; preview again");
    },
  });
  expect(await stale.callbacks.applyConfirmedPromotion({ preview, confirmed: false })).toEqual({
    status: "failed",
    message: "promotion not confirmed",
  });
  expect(stale.calls).toEqual([]);
  expect(await stale.callbacks.applyConfirmedPromotion({ preview, confirmed: true })).toEqual({
    status: "conflict",
    message: "promotion target changed; preview again",
  });
});

test("propagates unavailable conflict assessment unchanged", async () => {
  const unknown = fixture({
    async assessConflicts() {
      return { status: "unknown", conflicts: [], reason: "classifier unavailable" };
    },
  });
  expect(await unknown.callbacks.conflicts()).toEqual({
    status: "unknown",
    conflicts: [],
    reason: "classifier unavailable",
  });
  const error = fixture({
    async assessConflicts() {
      return { status: "error", conflicts: [], reason: "rules unavailable" };
    },
  });
  expect(await error.callbacks.conflicts()).toEqual({
    status: "error",
    conflicts: [],
    reason: "rules unavailable",
  });
});

test("promotionPreviewLines renders the grounded exception warning before the diff", () => {
  const lines = promotionPreviewLines({
    diff: "+added\n context",
    warning:
      "Promotion is for durable rules; time-bounded exceptions should remain learnings and be removed when obsolete.",
  });
  expect(lines[0]).toEqual({ text: "Promote into .revu.yaml — review the diff", bold: true });
  expect(lines[1]).toEqual({ text: "" });
  expect(lines[2]).toEqual({
    text: "Promotion is for durable rules; time-bounded exceptions should remain learnings and be removed when obsolete.",
    fg: "warning",
    bold: true,
  });
  expect(lines[3]).toEqual({ text: "" });
  expect(lines[4]).toEqual({ text: "+added", fg: "diff_add" });
  expect(lines[5]).toEqual({ text: " context", fg: "diff_ctx" });
});

test("promotionPreviewLines renders no warning for an ordinary rule preview", () => {
  const lines = promotionPreviewLines({ diff: "+added\n-removed\n context" });
  expect(lines).toEqual([
    { text: "Promote into .revu.yaml — review the diff", bold: true },
    { text: "" },
    { text: "+added", fg: "diff_add" },
    { text: "-removed", fg: "diff_del" },
    { text: " context", fg: "diff_ctx" },
  ]);
});
