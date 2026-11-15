import { expect, test } from "bun:test";
import { type ApprovalReason, type ApprovalRunStatus, decideApproval } from "../src/stages/approval.ts";

const statuses = ["completed", "partial", "failed", "aborted", "refused"] as const;

const finding = (
  severity: "critical" | "high" | "medium" | "low",
  verdict: "real" | "false" | "unsure" | "n/a",
) => ({
  severity,
  verdict,
});

test("absent approval mode returns undefined for every run status", () => {
  for (const status of statuses) {
    expect(decideApproval({ mode: undefined, status, findings: [] })).toBeUndefined();
  }
});

test("live mode short-circuits every run status while retaining truthful blocking count", () => {
  const findings = [finding("high", "real"), finding("critical", "false")];
  for (const status of statuses) {
    expect(decideApproval({ mode: "live", status, findings })).toEqual({
      mode: "live",
      decision: "live_blocked",
      reason: "live_unsupported",
      blocking: 1,
    });
  }
});

test("shadow mode maps every run status before finding eligibility", () => {
  const expected: Record<Exclude<ApprovalRunStatus, "completed">, ApprovalReason> = {
    partial: "run_partial",
    refused: "run_refused",
    aborted: "run_aborted",
    failed: "run_failed",
  };
  for (const status of statuses) {
    const result = decideApproval({ mode: "shadow", status, findings: [finding("high", "real")] });
    if (status === "completed") {
      expect(result).toEqual({
        mode: "shadow",
        decision: "not_eligible",
        reason: "blocking_findings",
        blocking: 1,
      });
    } else {
      expect(result).toEqual({
        mode: "shadow",
        decision: "not_eligible",
        reason: expected[status],
        blocking: 1,
      });
    }
  }
});

test("shadow completed would approve when findings are nonblocking", () => {
  expect(
    decideApproval({
      mode: "shadow",
      status: "completed",
      findings: [
        finding("low", "real"),
        finding("medium", "unsure"),
        finding("critical", "false"),
        finding("high", "false"),
      ],
    }),
  ).toEqual({
    mode: "shadow",
    decision: "would_approve",
    reason: "no_blocking_findings",
    blocking: 0,
  });
});

test("only explicit false clears critical and high findings", () => {
  const findings = [
    finding("critical", "real"),
    finding("critical", "unsure"),
    finding("critical", "n/a"),
    finding("high", "real"),
    finding("high", "unsure"),
    { severity: "high" } as never,
    finding("critical", "false"),
    finding("high", "false"),
    finding("medium", "n/a"),
    { severity: "medium" } as never,
    finding("low", "n/a"),
    { severity: "low" } as never,
  ];
  const result = decideApproval({ mode: "shadow", status: "completed", findings });
  expect(result).toMatchObject({ blocking: 6 });
  expect(decideApproval({ mode: "shadow", status: "completed", findings })).toEqual(result);
});

test("decision is deterministic and does not mutate inputs", () => {
  const findings = Object.freeze([
    Object.freeze(finding("high", "unsure")),
    Object.freeze(finding("low", "real")),
  ]);
  const input = Object.freeze({ mode: "shadow" as const, status: "completed" as const, findings });
  const first = decideApproval(input);
  const second = decideApproval(input);
  expect(first).toEqual(second);
  expect(input).toEqual({ mode: "shadow", status: "completed", findings });
});
