import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runRunsInspectCommand } from "../src/cli/runs-inspect.ts";
import { type OutputEvent, validateOutputEvent } from "../src/output/protocol.ts";
import { DOCUMENTATION_VALIDATION_REASONS, type DocumentationValidationCode } from "../src/runner/runner.ts";
import {
  type DocumentationInventoryProgress,
  runDocumentationInventory,
} from "../src/stages/documentation.ts";
import { StateDb } from "../src/state/db.ts";
import type { Finding } from "../src/types.ts";

const sentinel = "PRIVATE_PARSER_SOURCE_SECRET";
const usage = { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0, turns: 1 };
const finding: Finding = {
  id: "a",
  file: "a.ts",
  line: 1,
  title: "fixture",
  body: "abc",
  source: "correctness",
  kind: "bug",
  severity: "medium",
  confidence: 1,
  verdict: "real",
};
const row = (overrides: object = {}) => ({
  candidate_id: "documentation-1",
  classification: "repository_only",
  claims: [],
  ...overrides,
});
const claim = { field: "body", start: 0, end: 1, assertion: "a", library: "zod", api: "parse" };
const rejected: Record<DocumentationValidationCode, string> = {
  invalid_json: sentinel,
  invalid_shape_or_count: "[]",
  invalid_candidate_ids: JSON.stringify([row({ candidate_id: sentinel })]),
  invalid_candidate_schema: JSON.stringify([row({ claims: null })]),
  unexpected_claims: JSON.stringify([row({ claims: [claim] })]),
  invalid_claim_schema: JSON.stringify([
    row({ classification: "external", claims: [{ ...claim, assertion: sentinel }] }),
  ]),
  duplicate_claim: JSON.stringify([row({ classification: "external", claims: [claim, claim] })]),
};

for (const code of Object.keys(rejected) as DocumentationValidationCode[]) {
  test(`inventory persists fixed ${code} detail without parser data`, async () => {
    const cwd = await mkdtemp(join(tmpdir(), "revu-inventory-detail-"));
    const state = await StateDb.open(":memory:");
    const progress: DocumentationInventoryProgress[] = [];
    let calls = 0;
    try {
      const result = await runDocumentationInventory({
        cwd,
        contributors: [{ task_id: "source", raw_id: finding.id, finding }],
        approvedPackages: new Set(),
        model: "test/model",
        runner: {
          name: "fake",
          check: async () => ({ ok: true, detail: "offline" }),
          run: async () => {
            calls++;
            return { text: rejected[code], usage, steps: 1, tokens_est: 2, usageComplete: true };
          },
        },
        onProgress: (event) => progress.push(event),
      });
      expect(calls).toBe(2);
      expect(result.task_counts).toEqual({ planned: 1, completed: 1, successful: 0, failed: 1 });
      expect(result.usage.input).toBe(2);
      const completed = progress.find((event) => event.event === "completed");
      expect(completed?.failure).toMatchObject({
        reason_code: "invalid_response",
        validation_code: code,
        validation_phase: "repair",
      });
      state.startRun({ id: code, repo: "owner/repo", mode: "branch" });
      state.finishRun(code, { status: "partial", planned: 1, completed: 1, failed: 1, successful: 0 });
      if (!completed?.failure || !completed.task_id) throw new Error("missing inventory failure identity");
      state.appendOutputEvent({
        ...baseEvent(code),
        failure: completed.failure,
        task_id: completed.task_id,
      });
      let output = "";
      await runRunsInspectCommand({
        state,
        runId: code,
        stdout: (text) => {
          output = text;
        },
      });
      expect(output).not.toContain(sentinel);
      const detail = JSON.parse(output).failure_diagnostics.rows[0];
      expect(detail.validation_detail).toBe(DOCUMENTATION_VALIDATION_REASONS[code]);
      expect(detail.validation_basis).toContain(
        detail.failure.validation_phase === "initial"
          ? "Initial parse result retained"
          : "Repair response validation result",
      );
    } finally {
      state.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });
}

for (const repair of ["invalid_json", "invalid_claim_schema"] as const) {
  test(`repair diagnoses latest ${repair} rejection while retaining initial siblings`, async () => {
    const cwd = await mkdtemp(join(tmpdir(), "revu-inventory-phase-"));
    const events: DocumentationInventoryProgress[] = [];
    let calls = 0;
    try {
      const result = await runDocumentationInventory({
        cwd,
        contributors: [finding, { ...finding, id: "b", body: "sibling" }].map((item) => ({
          task_id: "source",
          raw_id: item.id,
          finding: item,
        })),
        approvedPackages: new Set(),
        model: "test/model",
        runner: {
          name: "fake",
          check: async () => ({ ok: true, detail: "" }),
          run: async () => ({
            text:
              calls++ === 0
                ? JSON.stringify([row({ claims: null }), row({ candidate_id: "documentation-2" })])
                : repair === "invalid_json"
                  ? rejected.invalid_json
                  : JSON.stringify([
                      row({ classification: "external", claims: [{}] }),
                      row({ candidate_id: "documentation-2", claims: null }),
                    ]),
            usage,
            steps: 1,
            tokens_est: 2,
          }),
        },
        onProgress: (event) => events.push(event),
      });
      expect(result.candidates[0]?.suppression_reason).toBe(
        repair === "invalid_json" ? "invalid inventory candidate schema" : "invalid inventory claim schema",
      );
      expect(result.candidates[1]).toMatchObject({ kind: "repository_only", complete: true });
      expect(events.at(-1)?.failure).toMatchObject({ validation_code: repair, validation_phase: "repair" });
      expect(calls).toBe(2);
      expect(result.complete).toBe(false);
      expect(result.task_counts).toEqual({ planned: 1, completed: 1, successful: 0, failed: 1 });
      expect(result.usage.input).toBe(2);
      expect(events.at(-1)?.result?.attempt_costs).toHaveLength(2);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
}

test("repair diagnostics are not derived from the merged candidate set", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "revu-inventory-merged-"));
  let calls = 0;
  let completed: DocumentationInventoryProgress | undefined;
  try {
    const result = await runDocumentationInventory({
      cwd,
      contributors: [finding, { ...finding, id: "b", body: "sibling" }].map((item) => ({
        task_id: "source",
        raw_id: item.id,
        finding: item,
      })),
      approvedPackages: new Set(),
      model: "test/model",
      runner: {
        name: "fake",
        check: async () => ({ ok: true, detail: "" }),
        run: async () => ({
          text: JSON.stringify(
            calls++ === 0
              ? [row(), row({ candidate_id: "documentation-2", claims: null })]
              : [
                  row({ classification: "external", claims: [{}] }),
                  row({ candidate_id: "documentation-2", claims: [claim] }),
                ],
          ),
          usage,
          steps: 1,
          tokens_est: 2,
        }),
      },
      onProgress: (event) => {
        if (event.event === "completed") completed = event;
      },
    });
    expect(result.candidates[0]).toMatchObject({ kind: "repository_only", complete: true });
    expect(result.candidates[1]?.suppression_reason).toBe("repository-only candidate has claims");
    expect(completed?.failure).toMatchObject({
      validation_code: "invalid_claim_schema",
      validation_phase: "repair",
    });
    expect(result.complete).toBeFalse();
    expect(result.task_counts).toEqual({ planned: 1, completed: 1, successful: 0, failed: 1 });
    expect(calls).toBe(2);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

function baseEvent(run_id: string): Extract<OutputEvent, { type: "task.completed" }> {
  return {
    type: "task.completed",
    run_id,
    ts: "2026-11-15T00:00:00.000Z",
    reviewer: "verifier",
    task_id: "a".repeat(64),
    model: "test/model",
    failed: true,
    chunk: 1,
    sample: 1,
    completed: 1,
    total: 1,
    findings_n: 0,
    duration_ms: 0,
    remaining_est_ms: 0,
  };
}

for (const scenario of ["legacy", "corrupt", "read-error", "capped"] as const) {
  test(`inspection ${scenario} failure diagnostics remain honestly unavailable`, async () => {
    const state = await StateDb.open(":memory:");
    try {
      state.startRun({ id: scenario, repo: "owner/repo", mode: "branch" });
      state.finishRun(scenario, { status: "partial", planned: 1, completed: 1, successful: 0, failed: 1 });
      const event = baseEvent(scenario);
      if (scenario === "legacy") state.appendOutputEvent(event);
      if (scenario === "capped") {
        for (let i = 0; i < 1000; i++)
          state.appendOutputEvent({ type: "run.skipped", run_id: scenario, ts: event.ts, reason: "fixture" });
        state.appendOutputEvent({
          ...event,
          failure: {
            stage: "documentation",
            task_id: "a".repeat(64),
            model: "test/model",
            reason_code: "invalid_response",
            validation_code: "invalid_json",
            validation_phase: "repair",
          },
        });
      }
      const spy =
        scenario === "corrupt" || scenario === "read-error" ? spyOn(state, "listOutputEvents") : undefined;
      if (scenario === "corrupt")
        spy?.mockReturnValue([
          {
            sequence: 1,
            event: {
              ...event,
              failure: {
                stage: "documentation",
                task_id: "a".repeat(64),
                model: "test/model",
                reason_code: "invalid_response",
                validation_code: sentinel,
                validation_phase: "repair",
              },
            },
          } as never,
        ]);
      if (scenario === "read-error")
        spy?.mockImplementation(() => {
          throw new Error(sentinel);
        });
      let output = "";
      expect(
        (
          await runRunsInspectCommand({
            state,
            runId: scenario,
            stdout: (text) => {
              output = text;
            },
          })
        ).exitCode,
      ).toBe(0);
      const inspected = JSON.parse(output);
      expect(output).not.toContain(sentinel);
      expect(inspected.failure_diagnostics.unavailable).toBe(1);
      if (scenario === "legacy") {
        expect(inspected.failure_diagnostics.rows[0].reason).toContain("unavailable");
        expect(inspected.failure_diagnostics.rows[0].stage).toBe("unavailable");
      } else expect(inspected.failure_diagnostics).toMatchObject({ rows: [], incomplete: true });
      if (scenario === "capped")
        expect(inspected.events).toMatchObject({ capped: true, status: "available" });
      if (scenario === "corrupt" || scenario === "read-error")
        expect(inspected.events.status).toBe("unavailable-or-corrupt");
      spy?.mockRestore();
    } finally {
      state.close();
    }
  });
}

test("validation metadata is documentation-only, paired and allowlisted", () => {
  const valid = {
    stage: "documentation",
    task_id: "a".repeat(64),
    model: "test/model",
    reason_code: "invalid_response",
    validation_code: "invalid_json",
    validation_phase: "repair",
  } as const;
  expect(() => validateOutputEvent({ ...baseEvent("valid"), failure: valid })).not.toThrow();
  for (const patch of [
    { validation_code: sentinel },
    { validation_phase: sentinel },
    { validation_phase: undefined },
    { validation_code: undefined },
    { stage: "review" },
    { reason_code: "runner_error" },
  ])
    expect(() =>
      validateOutputEvent({ ...baseEvent("bad"), failure: { ...valid, ...patch } } as never),
    ).toThrow();
});
