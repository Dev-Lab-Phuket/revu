// Findings triage: accept/dispute/reject(+proposal)/undo. Pure state helpers
// only — app.ts owns the mutable stage, calls TriageCallbacks, and applies
// generation/teardown guards. No storage, process, or pipeline imports.
import type { KeyEvent } from "@opentui/core";
import type { TriageLearningProposal, TriageReceipt } from "./actions.ts";
import { isChar, isEnter, isEscape, isTab } from "./keys.ts";
import type { ThemeToken } from "./theme.ts";
import type { Line } from "./view.ts";

export type TriageKeyAction =
  | { type: "accept" }
  | { type: "dispute" }
  | { type: "reject" }
  | { type: "undo" }
  | { type: "none" };

/** Only meaningful while idle (no modal open) and a finding is selected. */
export function handleTriageIdleKey(key: KeyEvent): TriageKeyAction {
  if (isChar(key, "a")) return { type: "accept" };
  if (isChar(key, "d")) return { type: "dispute" };
  if (isChar(key, "r")) return { type: "reject" };
  if (isChar(key, "u")) return { type: "undo" };
  return { type: "none" };
}

/** Which field of the proposed learning is being edited (if any). `kind`
 * and `scope` are fixed enums cycled with dedicated keys — no free text,
 * no invalid value is reachable. `pattern` and `statement` are free text. */
export type ProposalField = "kind" | "scope" | "pattern" | "statement";

export type TriageStage =
  | { kind: "idle" }
  | { kind: "loading"; intent: "accept" | "dispute" | "reject" | "undo" }
  | { kind: "reason-input"; input: string }
  | { kind: "proposing" }
  | {
      kind: "proposal-review";
      proposal: TriageLearningProposal;
      editingField?: Extract<ProposalField, "pattern" | "statement">;
      editInput: string;
    }
  | { kind: "applying" }
  | { kind: "undoing" };

/** Stages that have started writing — never dismissible via Escape, never
 * overlapped with a second concurrent request. */
export function isTriagePersisting(stage: TriageStage): boolean {
  return stage.kind === "applying" || stage.kind === "undoing";
}

const KIND_CYCLE: readonly TriageLearningProposal["candidate"]["kind"][] = [
  "exception",
  "rule",
  "preference",
];
const SCOPE_CYCLE: readonly (TriageLearningProposal["candidate"]["scope"] | undefined)[] = [
  undefined,
  "file",
  "path",
  "rule",
  "repo",
];

export function nextProposalKind(
  kind: TriageLearningProposal["candidate"]["kind"],
): TriageLearningProposal["candidate"]["kind"] {
  const index = KIND_CYCLE.indexOf(kind);
  return KIND_CYCLE[(index + 1) % KIND_CYCLE.length] ?? kind;
}

export function nextProposalScope(
  scope: TriageLearningProposal["candidate"]["scope"],
): TriageLearningProposal["candidate"]["scope"] {
  const index = SCOPE_CYCLE.indexOf(scope);
  return SCOPE_CYCLE[(index + 1) % SCOPE_CYCLE.length];
}

export type ProposalReviewKeyAction =
  | { type: "confirm" }
  | { type: "cycle-kind" }
  | { type: "cycle-scope" }
  | { type: "edit-pattern" }
  | { type: "edit-statement" }
  | { type: "cancel" }
  | { type: "none" };

/** Pure key mapping for the read-only (not currently editing a free-text
 * field) proposal-review stage. `k`/`s` cycle the fixed enums instantly;
 * `p`/`e` open the pattern/statement line editors. */
export function handleProposalReviewKey(key: KeyEvent): ProposalReviewKeyAction {
  if (isEnter(key)) return { type: "confirm" };
  if (isChar(key, "k")) return { type: "cycle-kind" };
  if (isChar(key, "s")) return { type: "cycle-scope" };
  if (isChar(key, "p")) return { type: "edit-pattern" };
  if (isChar(key, "e")) return { type: "edit-statement" };
  if (isEscape(key) || isChar(key, "q")) return { type: "cancel" };
  return { type: "none" };
}

export type ProposalEditKeyAction =
  | { type: "type"; input: string }
  | { type: "submit" }
  | { type: "cancel" }
  | { type: "none" };

/** Pure key mapping while a free-text field (pattern/statement) is focused.
 * Tab returns to the read-only review without discarding the other field. */
export function handleProposalEditKey(input: string, key: KeyEvent): ProposalEditKeyAction {
  if (isEscape(key) || isTab(key)) return { type: "cancel" };
  if (isEnter(key)) return { type: "submit" };
  if (key.name === "backspace") return { type: "type", input: input.slice(0, -1) };
  if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta)
    return { type: "type", input: input + key.sequence };
  return { type: "none" };
}

export function outcomeColor(outcome: "open" | "accepted" | "rejected" | "question"): ThemeToken {
  if (outcome === "accepted") return "success";
  if (outcome === "rejected") return "error";
  if (outcome === "question") return "warning";
  return "muted";
}

export function receiptColor(status: TriageReceipt["status"]): ThemeToken {
  if (status === "committed") return "success";
  if (status === "pending" || status === "aborted") return "warning";
  return "error"; // conflict or failed
}

/** One line summarizing the last committed/known outcome for the selected
 * finding — always authoritative (from loadTriage), never assumed. */
export function triageOutcomeLine(outcome: "open" | "accepted" | "rejected" | "question"): Line | undefined {
  if (outcome === "open") return undefined;
  return { text: `Triage: ${outcome}`, fg: outcomeColor(outcome), bold: true };
}

/** A pending/conflict/failed/committed receipt banner. Committed receipts are
 * transient — the caller clears them once the refreshed load lands. */
export function triageReceiptLine(receipt: TriageReceipt): Line {
  const suffix = receipt.message ? ` — ${receipt.message}` : "";
  return { text: `Triage ${receipt.status}${suffix}`, fg: receiptColor(receipt.status), bold: true };
}

/** Names the finding a committed undo actually restored — session-level
 * undo can affect a different finding than the one selected when `u` was
 * pressed, so the status must say which one, never imply it was selection. */
export function undoStatusMessage(affected: NonNullable<TriageReceipt["affected"]>): string {
  const outcome =
    affected.restoredOutcome && affected.restoredOutcome !== "open" ? affected.restoredOutcome : "open";
  return `Undo restored finding ${affected.findingId} to ${outcome}.`;
}

const CANDIDATE_LABEL: Record<TriageLearningProposal["candidate"]["kind"], string> = {
  exception: "exception",
  rule: "rule",
  preference: "preference",
};

/** Renders the proposed learning (kind/scope/pattern/statement) for review.
 * Each field shows whether it is the one currently focused for editing —
 * keyboard-only, narrow-safe, no field is read-only-forever. */
export function proposalLines(stage: Extract<TriageStage, { kind: "proposal-review" }>): Line[] {
  const { proposal, editingField, editInput } = stage;
  const { candidate } = proposal;
  const lines: Line[] = [];
  lines.push({ text: "Proposed learning — reject context", bold: true });
  lines.push({ text: `reason: ${proposal.reason}`, fg: "muted" });
  lines.push({ text: "" });
  lines.push({ text: `kind (k to cycle):     ${CANDIDATE_LABEL[candidate.kind]}` });
  lines.push({ text: `scope (s to cycle):    ${candidate.scope ?? "(none)"}` });
  if (editingField === "pattern") {
    lines.push({ text: "pattern (editing):", bold: true });
    lines.push({ text: `> ${editInput}`, fg: "accent" });
  } else {
    lines.push({ text: `pattern (p to edit):   ${candidate.pattern ?? "(none)"}` });
  }
  if (candidate.rule_id) lines.push({ text: `rule_id: ${candidate.rule_id}` });
  lines.push({ text: "" });
  if (editingField === "statement") {
    lines.push({ text: "statement (editing):", bold: true });
    lines.push({ text: `> ${editInput}`, fg: "accent" });
  } else {
    lines.push({ text: "statement (e to edit):", bold: true });
    lines.push({ text: candidate.statement });
  }
  return lines;
}

/** Footer hint for the current triage modal stage. */
export function triageModalHint(stage: TriageStage): string {
  switch (stage.kind) {
    case "reason-input":
      return "enter propose learning  esc cancel (writes nothing)";
    case "proposal-review":
      return stage.editingField
        ? "enter save field  esc/tab cancel edit"
        : "enter confirm & apply  k kind  s scope  p pattern  e statement  esc cancel (writes nothing)";
    case "loading":
    case "proposing":
      return "working… esc cancel (nothing written yet)";
    case "applying":
    case "undoing":
      return "writing… cannot be cancelled";
    default:
      return "";
  }
}

/** Full modal body for the current triage stage (title omitted — the caller
 * prepends the screen title so this stays reusable for the body only). */
export function triageModalLines(stage: TriageStage): Line[] {
  switch (stage.kind) {
    case "loading":
      return [{ text: "Loading triage state…", fg: "muted" }];
    case "reason-input":
      return [
        { text: "Reject — one-line reason:", bold: true },
        { text: `> ${stage.input}`, fg: "accent" },
      ];
    case "proposing":
      return [{ text: "Preparing learning proposal…", fg: "muted" }];
    case "proposal-review":
      return proposalLines(stage);
    case "applying":
      return [{ text: "Applying triage…", fg: "muted" }];
    case "undoing":
      return [{ text: "Undoing last triage action…", fg: "muted" }];
    default:
      return [];
  }
}
