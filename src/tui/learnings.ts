// Learnings screen: bounded scrollable table + edit/remove/promote/conflicts
// modals. Pure state helpers only — app.ts owns the mutable stage, calls
// LearningsCallbacks, and applies staleness/teardown guards. No storage,
// process, or pipeline imports. Every mutation carries the repository the
// UI has selected plus the immutable record hash captured at load time —
// never a shared/constant token, never re-derived mid-flow.
import type { KeyEvent } from "@opentui/core";
import type { Learning, LearningScope } from "../types.ts";
import { clampIndex } from "./findings.ts";
import { isChar, isDown, isEnter, isEscape, isHelp, isQuit, isTab, isUp } from "./keys.ts";
import type { ThemeToken } from "./theme.ts";
import type { Line } from "./view.ts";

export type LearningsReceiptStatus = "committed" | "pending" | "conflict" | "failed";
export interface LearningsReceipt {
  status: LearningsReceiptStatus;
  message?: string;
}

/** One loaded record: the learning plus the record hash it was loaded with.
 * The hash travels unchanged from load through edit/remove confirm — the UI
 * never invents or refreshes a token itself. */
export interface LearningsListItem {
  learning: Learning;
  recordHash: string;
}

export interface LearningsLoadResult {
  learnings: LearningsListItem[];
}

export interface PromotionPreview {
  /** Unified-diff-shaped text against primary `.revu.yaml` (CodeRabbit fallback); shown verbatim. */
  diff: string;
  /** Grounded warning from the CLI promotion preview (e.g. promoting a
   * time-bounded exception into a durable rule) — absent for ordinary rules.
   * Rendered before the diff, ahead of confirmation. */
  warning?: string;
}

export interface ConflictsResult {
  /** True when the check itself could not run (e.g. no network/file access) —
   * this is NOT the same as "no conflicts found" and must render distinctly. */
  unavailable: boolean;
  hasConflicts: boolean;
  details?: string[];
}

export interface LearningsCallbacks {
  /** `repo` is the repository currently selected in the UI (the open run's
   * repo, or the highlighted dashboard row's repo) — never a default the
   * adapter picks on its own. `runId` pins run-scoped policy; omit it for
   * dashboard actions, even when a backend retains a previously opened run. */
  loadLearnings(input: { repo: string; runId?: string }): Promise<LearningsLoadResult>;
  editLearning(input: {
    repo: string;
    runId?: string;
    id: string;
    statement: string;
    scope: LearningScope;
    /** Effective pattern for the chosen scope — `"**"` for repo, a concrete
     * glob/path otherwise. Never left inconsistent with `scope`. */
    pattern: string;
    expectedRecordHash: string;
  }): Promise<LearningsReceipt>;
  removeLearning(input: {
    repo: string;
    runId?: string;
    id: string;
    expectedSourceThread: string;
    expectedRecordHash: string;
  }): Promise<LearningsReceipt>;
  previewPromotion(input: { repo: string; runId?: string; id: string }): Promise<PromotionPreview>;
  applyPromotion(input: { repo: string; runId?: string; id: string }): Promise<LearningsReceipt>;
  checkConflicts(input: { repo: string; runId?: string; id: string }): Promise<ConflictsResult>;
}

export type LearningsListAction =
  | { type: "move"; index: number }
  | { type: "edit" }
  | { type: "remove" }
  | { type: "preview-promotion" }
  | { type: "conflicts" }
  | { type: "help" }
  | { type: "back" }
  | { type: "none" };

export function handleLearningsListKey(
  count: number,
  selectedIndex: number,
  key: KeyEvent,
): LearningsListAction {
  if (isQuit(key) || isEscape(key)) return { type: "back" };
  if (isHelp(key)) return { type: "help" };
  if (isDown(key)) return { type: "move", index: clampIndex(selectedIndex + 1, count) };
  if (isUp(key)) return { type: "move", index: clampIndex(selectedIndex - 1, count) };
  if (isChar(key, "e")) return { type: "edit" };
  if (isChar(key, "x")) return { type: "remove" };
  if (isChar(key, "p")) return { type: "preview-promotion" };
  if (isChar(key, "c")) return { type: "conflicts" };
  return { type: "none" };
}

export type RemoveConfirmAction = { type: "confirm" } | { type: "cancel" } | { type: "none" };

export function handleRemoveConfirmKey(key: KeyEvent): RemoveConfirmAction {
  if (isChar(key, "y") || isEnter(key)) return { type: "confirm" };
  if (isChar(key, "n") || isEscape(key) || isChar(key, "q")) return { type: "cancel" };
  return { type: "none" };
}

export type PromotionPreviewAction = { type: "confirm" } | { type: "cancel" } | { type: "none" };

export function handlePromotionPreviewKey(key: KeyEvent): PromotionPreviewAction {
  if (isEnter(key)) return { type: "confirm" };
  if (isEscape(key) || isChar(key, "q")) return { type: "cancel" };
  return { type: "none" };
}

const SCOPE_CYCLE: readonly LearningScope[] = ["file", "path", "rule", "repo"];

/** Cycles the learning-edit scope field. Keyboard-only — no free text, no
 * invalid value is reachable. */
export function nextLearningScope(scope: LearningScope): LearningScope {
  const index = SCOPE_CYCLE.indexOf(scope);
  return SCOPE_CYCLE[(index + 1) % SCOPE_CYCLE.length] ?? scope;
}

export type EditInputField = "statement" | "scope" | "pattern";

/** Tab order: statement -> scope -> pattern -> statement. */
export function nextEditField(field: EditInputField): EditInputField {
  if (field === "statement") return "scope";
  if (field === "scope") return "pattern";
  return "statement";
}

/** Repo scope always uses `"**"`, shown plainly rather than silently applied.
 * Leaving repo scope clears a leftover `"**"` so the user must supply a
 * concrete pattern for file/path/rule — scope and pattern never drift apart. */
export function defaultPatternForScope(scope: LearningScope, currentPattern: string): string {
  if (scope === "repo") return "**";
  return currentPattern === "**" ? "" : currentPattern;
}

/** `undefined` means valid. Repo scope is always valid (pattern is fixed to
 * `"**"`); file/path/rule require a concrete, non-wildcard pattern. */
export function validateLearningPattern(scope: LearningScope, pattern: string): string | undefined {
  if (scope === "repo") return undefined;
  const trimmed = pattern.trim();
  if (trimmed.length === 0 || trimmed === "**") return "Pattern is required for file/path/rule scope.";
  return undefined;
}

export type EditInputKeyAction =
  | { type: "type"; input: string }
  | { type: "toggle-field" }
  | { type: "cycle-scope" }
  | { type: "submit" }
  | { type: "cancel" }
  | { type: "none" };

/** Pure key mapping for one field of the learning-edit modal. `scope` cycles
 * (keyboard-only, no typing); `statement`/`pattern` are free text — the
 * caller passes whichever text belongs to the currently focused field. */
export function handleEditInputKey(field: EditInputField, input: string, key: KeyEvent): EditInputKeyAction {
  if (isEscape(key)) return { type: "cancel" };
  if (isTab(key)) return { type: "toggle-field" };
  if (field === "scope") {
    if (isEnter(key)) return { type: "submit" };
    if (isChar(key, "s") || isLeftRight(key)) return { type: "cycle-scope" };
    return { type: "none" };
  }
  if (isEnter(key)) return { type: "submit" };
  if (key.name === "backspace") return { type: "type", input: input.slice(0, -1) };
  if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta)
    return { type: "type", input: input + key.sequence };
  return { type: "none" };
}

function isLeftRight(key: KeyEvent): boolean {
  return key.name === "left" || key.name === "right";
}

export type LearningsStage =
  | { kind: "idle" }
  | { kind: "loading" }
  | {
      kind: "edit-input";
      field: EditInputField;
      statement: string;
      scope: LearningScope;
      pattern: string;
      error?: string;
    }
  | { kind: "applying-edit" }
  | { kind: "remove-confirm" }
  | { kind: "removing" }
  | { kind: "promotion-loading" }
  | { kind: "promotion-preview"; preview: PromotionPreview }
  | { kind: "promotion-applying" }
  | { kind: "conflicts-loading" }
  | { kind: "conflicts-result"; result: ConflictsResult };

/** Stages that have started writing — never dismissible, never overlapped. */
export function isLearningsPersisting(stage: LearningsStage): boolean {
  return stage.kind === "applying-edit" || stage.kind === "removing" || stage.kind === "promotion-applying";
}

function pad(s: string, n: number): string {
  return s.length >= n ? s.slice(0, n) : s + " ".repeat(n - s.length);
}

export function learningsHeaderLines(): Line[] {
  return [
    { text: "revu — learnings", fg: "heading", bold: true },
    { text: "e edit  x remove  p promote  c conflicts  q back", fg: "muted" },
  ];
}

export function learningRowLine(learning: Learning, selected: boolean, width: number): Line {
  const marker = selected ? "▸ " : "  ";
  const origin = learning.source.origin ?? "pr";
  const lastHit = learning.last_hit ?? "never";
  const text =
    `${marker}${pad(learning.kind, 10)}${pad(learning.scope, 6)}${pad(origin, 4)} ` +
    `hits:${pad(String(learning.hits), 3)} last:${pad(lastHit, 10)} ${learning.statement}`;
  const bounded = text.length > width ? text.slice(0, Math.max(0, width)) : text;
  return selected ? { text: bounded, bold: true, fg: "selection_fg", bg: "selection_bg" } : { text: bounded };
}

/** One row per learning — the scrollable part of the table, windowed by the caller. */
export function learningsRowLines(
  learnings: readonly Learning[],
  selectedIndex: number,
  width: number,
): Line[] {
  if (learnings.length === 0) return [{ text: "No learnings recorded yet." }];
  const selected = clampIndex(selectedIndex, learnings.length);
  return learnings.map((l, i) => learningRowLine(l, i === selected, width));
}

export function receiptColor(status: LearningsReceiptStatus): ThemeToken {
  if (status === "committed") return "success";
  if (status === "pending") return "warning";
  return "error"; // conflict or failed
}

export function learningsReceiptLine(receipt: LearningsReceipt): Line {
  const suffix = receipt.message ? ` — ${receipt.message}` : "";
  return { text: `Learnings ${receipt.status}${suffix}`, fg: receiptColor(receipt.status), bold: true };
}

/** Keyboard-only, narrow-safe: statement and pattern are wrapped input
 * lines, scope is a fixed enum with no typing. Shows which field has focus
 * and any validation error inline — never a silent no-op. Repo scope's
 * pattern is always `"**"` and never shown editable, so scope and pattern
 * can never be displayed inconsistent with each other. */
export function editLearningLines(
  learning: Learning,
  stage: Extract<LearningsStage, { kind: "edit-input" }>,
): Line[] {
  const lines: Line[] = [{ text: "Edit learning", bold: true }];
  lines.push({
    text: `statement${stage.field === "statement" ? " (editing)" : ""}:`,
    bold: stage.field === "statement",
  });
  lines.push(
    stage.field === "statement"
      ? { text: `> ${stage.statement}`, fg: "accent" }
      : { text: `> ${stage.statement}` },
  );
  lines.push({ text: "" });
  lines.push(
    stage.field === "scope"
      ? { text: `scope (s/←/→ to change): ${stage.scope}`, fg: "accent", bold: true }
      : { text: `scope: ${stage.scope}` },
  );
  if (stage.scope === "repo") {
    lines.push({ text: `pattern: ${stage.pattern} (fixed for repo scope)`, fg: "muted" });
  } else {
    lines.push({
      text: `pattern${stage.field === "pattern" ? " (editing)" : ""}:`,
      bold: stage.field === "pattern",
    });
    lines.push(
      stage.field === "pattern"
        ? { text: `> ${stage.pattern}`, fg: "accent" }
        : { text: `> ${stage.pattern}` },
    );
  }
  lines.push({ text: `kind: ${learning.kind}`, fg: "muted" });
  if (stage.error) {
    lines.push({ text: "" });
    lines.push({ text: stage.error, fg: "error", bold: true });
  }
  return lines;
}

export function removeConfirmLines(learning: Learning): Line[] {
  return [
    { text: "Remove this learning?", bold: true, fg: "error" },
    { text: learning.statement },
    { text: "" },
    { text: "y confirm   n cancel" },
  ];
}

export function promotionPreviewLines(preview: PromotionPreview): Line[] {
  const lines: Line[] = [{ text: "Promote into .revu.yaml — review the diff", bold: true }, { text: "" }];
  if (preview.warning) lines.push({ text: preview.warning, fg: "warning", bold: true }, { text: "" });
  for (const l of preview.diff.split("\n")) {
    const fg: ThemeToken = l.startsWith("+") ? "diff_add" : l.startsWith("-") ? "diff_del" : "diff_ctx";
    lines.push({ text: l, fg });
  }
  return lines;
}

export function conflictsLines(result: ConflictsResult): Line[] {
  if (result.unavailable) {
    // Distinct from "no conflicts": the check itself could not run.
    return [{ text: "Conflict check unavailable — could not verify.", fg: "warning", bold: true }];
  }
  if (!result.hasConflicts) return [{ text: "No conflicts found.", fg: "success" }];
  const lines: Line[] = [{ text: "Conflicts found:", fg: "error", bold: true }];
  for (const d of result.details ?? []) lines.push({ text: `  ${d}` });
  return lines;
}
