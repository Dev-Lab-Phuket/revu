import type { Finding } from "../types.ts";

export type ApprovalMode = "shadow" | "live";
export type ApprovalDecision = "would_approve" | "not_eligible" | "live_blocked";
export type ApprovalReason =
  | "no_blocking_findings"
  | "blocking_findings"
  | "run_partial"
  | "run_refused"
  | "run_aborted"
  | "run_failed"
  | "live_unsupported";
export interface ApprovalResult {
  mode: ApprovalMode;
  decision: ApprovalDecision;
  reason: ApprovalReason;
  blocking: number;
}
export type ApprovalRunStatus = "completed" | "partial" | "failed" | "aborted" | "refused";

export function formatApproval(approval: ApprovalResult | undefined): string | undefined {
  if (!approval) return undefined;
  if (approval.mode === "live") return "Approval (live): blocked — live approval is not supported in v1";
  switch (approval.reason) {
    case "no_blocking_findings":
      return "Approval (shadow): would approve — no blocking findings";
    case "blocking_findings":
      return `Approval (shadow): not eligible — ${approval.blocking} blocking finding${approval.blocking === 1 ? "" : "s"}`;
    case "run_partial":
      return "Approval (shadow): not eligible — run partial";
    case "run_refused":
      return "Approval (shadow): not eligible — run refused";
    case "run_aborted":
      return "Approval (shadow): not eligible — run aborted";
    case "run_failed":
      return "Approval (shadow): not eligible — run failed";
  }
}

export function decideApproval(input: {
  mode: ApprovalMode | undefined;
  status: ApprovalRunStatus;
  findings: readonly Pick<Finding, "severity" | "verdict">[];
}): ApprovalResult | undefined {
  const blocking = input.findings.filter(
    ({ severity, verdict }) => (severity === "critical" || severity === "high") && verdict !== "false",
  ).length;

  if (!input.mode) return undefined;
  if (input.mode === "live") {
    return { mode: "live", decision: "live_blocked", reason: "live_unsupported", blocking };
  }
  if (input.status !== "completed") {
    const reason = {
      partial: "run_partial",
      refused: "run_refused",
      aborted: "run_aborted",
      failed: "run_failed",
    } as const;
    return { mode: "shadow", decision: "not_eligible", reason: reason[input.status], blocking };
  }
  return blocking > 0
    ? { mode: "shadow", decision: "not_eligible", reason: "blocking_findings", blocking }
    : { mode: "shadow", decision: "would_approve", reason: "no_blocking_findings", blocking };
}
