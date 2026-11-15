// TUI app shell: read-only client of TuiState/RunSummary/Finding DTOs plus
// Phase 3 triage/actions/learnings callbacks. No pipeline, DB, or child-
// process imports — CLI wiring supplies data, callbacks own side effects.
// Renderer is always destroyed in a finally block.
import {
  BoxRenderable,
  CliRenderEvents,
  type CliRenderer,
  CodeRenderable,
  type KeyEvent,
  LineNumberRenderable,
  RGBA,
  TextAttributes,
  TextRenderable,
  createCliRenderer,
} from "@opentui/core";
import type { Finding, LearningScope } from "../types.ts";
import type {
  LoadedTriage,
  TriageCallbacks,
  TriageFindingRef,
  TriageLearningProposal,
  TriageOutcome,
  TriageReceipt,
  TuiAskCallbacks,
  TuiAskReceipt,
  TuiRerunCallbacks,
  TuiSystemCallbacks,
} from "./actions.ts";
import {
  type DashboardModel,
  dashboardFooterLines,
  dashboardHeaderLines,
  dashboardRunRows,
  handleDashboardKey,
} from "./dashboard.ts";
import type { TuiState } from "./events.ts";
import {
  type DetailMode,
  type FindingDetailExtra,
  type FindingsFilter,
  applyFilterKeystroke,
  clampIndex,
  detailLines,
  findingRowLine,
  findingsHeaderLines,
  handleFindingsListKey,
  parseFilter,
  visibleFindings,
} from "./findings.ts";
import { findingsLayout } from "./findings-layout.ts";
import { helpLines } from "./help.ts";
import {
  GLOBAL_HINTS,
  isChar,
  isCharShift,
  isCtrlC,
  isDown,
  isEnter,
  isEscape,
  isFilter,
  isHelp,
  isQuit,
  isTab,
  isUp,
} from "./keys.ts";
import {
  type LearningsCallbacks,
  type LearningsListItem,
  type LearningsReceipt,
  type LearningsStage,
  conflictsLines,
  defaultPatternForScope,
  editLearningLines,
  handleEditInputKey,
  handleLearningsListKey,
  handlePromotionPreviewKey,
  handleRemoveConfirmKey,
  isLearningsPersisting,
  learningsHeaderLines,
  learningsReceiptLine,
  learningsRowLines,
  nextEditField,
  nextLearningScope,
  promotionPreviewLines,
  removeConfirmLines,
  validateLearningPattern,
} from "./learnings.ts";
import { ParserCache } from "./parser-cache.ts";
import { computeTotals, handleProgressKey, progressLines } from "./progress.ts";
import { filetypeForPath, syntaxStyleForTheme } from "./syntax.ts";
import { createTextMeasure } from "./text-width.ts";
import type { Theme, ThemePicker, ThemeToken } from "./theme.ts";
import { findingBackgroundSeparation } from "./theme.ts";
import {
  type ThemePickerOpen,
  handleThemePickerKey,
  themePickerHint,
  themePickerRowLines,
  themePickerStatusLines,
  themePickerTitleLine,
} from "./theme-picker.ts";
import { resolveThemePalette } from "./theme-render.ts";
import {
  type TriageStage,
  handleProposalEditKey,
  handleProposalReviewKey,
  handleTriageIdleKey,
  isTriagePersisting,
  nextProposalKind,
  nextProposalScope,
  triageModalHint,
  triageModalLines,
  triageOutcomeLine,
  triageReceiptLine,
  undoStatusMessage,
} from "./triage.ts";
import { type Line, clampScroll, keepVisible, windowOf, wrapLines } from "./view.ts";

export type { DashboardModel, DashboardRunRow } from "./dashboard.ts";
export type { DetailMode, FindingDetailExtra, FindingsFilter } from "./findings.ts";
export type { LearningsCallbacks, LearningsListItem, LearningsReceipt } from "./learnings.ts";
export type { Line } from "./view.ts";

export interface RunViewModel {
  runId: string;
  state: TuiState;
}

export interface FindingDetailResult {
  ruleText?: string;
  verifierReason?: string;
  excerpt?: { text: string; startLine: number };
  /** Excerpt-specific failure; ruleText/verifierReason still render. */
  error?: string;
}

/** `o` result: the callback owns spawning the editor process; the app only
 * suspends/resumes the renderer around the call. */
export interface EditorOpenResult {
  opened: boolean;
  path?: string;
  message?: string;
}

export interface TuiAppCallbacks {
  /** Fetch a run (from the state DB, replayed) to view in Progress/Findings. */
  onOpenRun: (runId: string) => Promise<RunViewModel>;
  /** Optional live feed for an in-flight run. `onError` reports poll/read
   * failures without discarding the last valid state already on screen. */
  onSubscribeRun?: (
    runId: string,
    onUpdate: (state: TuiState) => void,
    onError: (error: unknown) => void,
  ) => () => void;
  /** Optional live feed for the dashboard (recent/in-flight runs, learnings). */
  onSubscribeDashboard?: (
    onUpdate: (dashboard: DashboardModel) => void,
    onError: (error: unknown) => void,
  ) => () => void;
  /** Optional per-finding extras (rule text, verifier reason, code excerpt). */
  onFetchFindingDetail?: (finding: Finding) => Promise<FindingDetailResult>;
  /** Findings triage: accept/dispute/reject(+proposal)/undo. */
  onTriage?: TriageCallbacks;
  /** Fix-prompt copy: `f` copies the selected finding, `F` makes exactly
   * one request for every verified finding. */
  onSystem?: TuiSystemCallbacks;
  /** Exact deep rerun of the finding's chunk (`R`). Absent means unavailable. */
  onRerun?: TuiRerunCallbacks;
  /** Open the selected finding in $EDITOR (`o`). The callback owns process
   * spawn; the app only suspends/resumes the renderer around the call. */
  onOpenInEditor?: (finding: Finding) => Promise<EditorOpenResult>;
  /** Learnings screen: list/edit/remove/promote/conflicts (`l`). */
  onLearnings?: LearningsCallbacks;
  /** Read-only PR question answering for the selected finding (`A`). */
  onAsk?: TuiAskCallbacks;
  /** Abort hook: called once, exactly when the user quits (q or Ctrl-C), after
   * any in-flight persistence has settled. Safe for the caller to close the
   * state DB immediately afterward — no write can still be pending. */
  onQuit?: () => void;
}

export interface TuiAppOptions {
  syntaxDownloads?: boolean;
  dashboard: DashboardModel;
  /** Launch straight into a run (e.g. `revu staged --tui`), skipping the dashboard. */
  initialRun?: RunViewModel;
  callbacks: TuiAppCallbacks;
  /** Initial resolved theme (§14r). Frozen; converted to renderer colors once. */
  theme: Theme;
  /** Frozen picker port for `t`. Absent means `t` is a no-op. */
  themePicker?: ThemePicker;
  /** Injected renderer for tests; a real terminal renderer is created otherwise. */
  renderer?: CliRenderer;
}

const MIN_WIDTH = 60;
const FOOTER_ROWS = 1;
const MAX_ERROR_CHARS = 240;

type Screen = "dashboard" | "progress" | "findings" | "learnings";
type FindingsFocus = "list" | "detail" | "excerpt";
interface ActionMessage {
  text: string;
  ok: boolean;
}

type AskStage =
  | { kind: "idle" }
  | { kind: "question"; input: string; error?: string }
  | { kind: "pending"; question: string; controller: AbortController; opId: number }
  | { kind: "result"; receipt: TuiAskReceipt; scroll: number; opId: number };

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Bounded: a runaway stack trace or huge payload never fills the screen. */
function boundedError(error: unknown): string {
  const message = describeError(error);
  return message.length > MAX_ERROR_CHARS ? `${message.slice(0, MAX_ERROR_CHARS)}…` : message;
}

export const ASK_MAX_QUESTION_CODE_POINTS = 2_000;

export interface AskInputResult {
  input: string;
  done: boolean;
  cancelled: boolean;
}

export function applyAskInputKeystroke(input: string, key: KeyEvent): AskInputResult {
  if (isEscape(key)) return { input, done: true, cancelled: true };
  if (isEnter(key)) return { input, done: true, cancelled: false };
  if (key.name === "backspace")
    return { input: Array.from(input).slice(0, -1).join(""), done: false, cancelled: false };
  if (
    key.sequence &&
    !key.ctrl &&
    !key.meta &&
    !key.sequence.includes("\n") &&
    !key.sequence.includes("\r")
  ) {
    const next = input + key.sequence;
    if (Array.from(next).length <= ASK_MAX_QUESTION_CODE_POINTS)
      return { input: next, done: false, cancelled: false };
  }
  return { input, done: false, cancelled: false };
}

function askStatusColor(status: TuiAskReceipt["status"]): ThemeToken {
  if (status === "completed") return "success";
  if (status === "refused" || status === "aborted") return "warning";
  return "error";
}

function askReceiptLines(receipt: TuiAskReceipt): Line[] {
  const lines: Line[] = [
    { text: `status: ${receipt.status}`, fg: askStatusColor(receipt.status), bold: true },
  ];
  if (receipt.message)
    lines.push({ text: `message: ${receipt.message}`, fg: askStatusColor(receipt.status) });
  if (receipt.answer) {
    lines.push({ text: "Answer", bold: true });
    lines.push(...receipt.answer.split(/\r\n|\r|\n/).map((text) => ({ text })));
  }
  if (receipt.citations.length > 0) {
    lines.push({ text: "Citations", bold: true });
    for (const citation of receipt.citations) {
      const range = citation.end_line ? `-${citation.end_line}` : "";
      lines.push({ text: `  ${citation.path}:${citation.line}${range}` });
      if (citation.quote) lines.push({ text: `    ${citation.quote}`, fg: "muted" });
    }
  }
  if (receipt.dropped_citations > 0)
    lines.push({ text: `dropped citations: ${receipt.dropped_citations}`, fg: "warning" });
  if (receipt.uncited) lines.push({ text: "uncited answer", fg: "warning" });
  if (receipt.answer_truncated) lines.push({ text: "answer truncated", fg: "warning" });
  if (receipt.limitations.length > 0) {
    lines.push({ text: "Limitations", bold: true });
    for (const limitation of receipt.limitations) lines.push({ text: `  ${limitation}`, fg: "muted" });
  }
  if (receipt.head_sha) lines.push({ text: `head: ${receipt.head_sha}`, fg: "muted" });
  if (receipt.base_sha) lines.push({ text: `base: ${receipt.base_sha}`, fg: "muted" });
  if (receipt.model) lines.push({ text: `model: ${receipt.model}`, fg: "muted" });
  lines.push({
    text:
      receipt.usage_detail_complete === false
        ? `usage: prompt ${receipt.usage.input + receipt.usage.cache_read} completion ${receipt.usage.output + receipt.usage.reasoning}; cache/reasoning unavailable; cost conservative, not an exact invoice`
        : `usage: in ${receipt.usage.input} cache ${receipt.usage.cache_read}/${receipt.usage.cache_write} out ${receipt.usage.output} reasoning ${receipt.usage.reasoning} turns ${receipt.usage.turns}`,
    fg: "muted",
  });
  lines.push({
    text: `cost: $${receipt.cost_usd.toFixed(6)}${receipt.cost_complete ? "" : " (incomplete)"}`,
    fg: "muted",
  });
  return lines;
}

function askModalLines(stage: AskStage, finding: Finding | undefined): Line[] {
  const context = finding
    ? [`context: ${finding.file}:${finding.line}`, `finding: ${finding.title}`].map((text) => ({ text }))
    : [];
  if (stage.kind === "question")
    return [
      { text: "revu — ask", fg: "heading", bold: true },
      ...context,
      { text: "" },
      { text: "Question (max 2,000 characters):", bold: true },
      { text: `> ${stage.input}`, fg: "accent" },
      {
        text: stage.error ? `Error: ${stage.error}` : `${Array.from(stage.input).length}/2,000`,
        fg: stage.error ? "error" : "muted",
        bold: Boolean(stage.error),
      },
    ];
  if (stage.kind === "pending")
    return [
      { text: "revu — ask", fg: "heading", bold: true },
      ...context,
      { text: "" },
      { text: "Asking pinned PR question…", fg: "info", bold: true },
      { text: `question: ${stage.question}`, fg: "muted" },
    ];
  if (stage.kind !== "result") return [];
  return [
    { text: "revu — ask result", fg: "heading", bold: true },
    ...context,
    { text: "" },
    ...askReceiptLines(stage.receipt),
  ];
}

export async function runTuiApp(options: TuiAppOptions): Promise<void> {
  // exitOnCtrlC stays off: OpenTUI's built-in handler would call
  // renderer.destroy() directly on Ctrl-C, bypassing unsubscribe/onQuit/resolve.
  // Ctrl-C is instead routed through the same quit path as `q` (see isCtrlC).
  // When a renderer is injected instead of created here (tests, or future
  // direct-renderer callers), the caller must set exitOnCtrlC: false itself —
  // there is no runtime setter to change it after construction.
  const renderer = options.renderer ?? (await createCliRenderer({ exitOnCtrlC: false }));
  let finish: () => void = () => {};
  try {
    const session = createSession(renderer, options);
    finish = session.finishOnce;
    await session.promise;
  } finally {
    // Idempotent: guarantees unsubscribe/onQuit ran even if the renderer was
    // destroyed externally (SIGINT/SIGTERM) or the session threw before quitting.
    finish();
    renderer.destroy();
  }
}

interface Session {
  promise: Promise<void>;
  finishOnce: () => void;
}

function codeDisplayRows(source: string, width: number): number {
  const maxWidth = Math.max(1, Math.floor(width));
  let rows = 0;
  for (const line of source.split(/\r\n|\r|\n/)) {
    let columns = 0;
    let lineRows = 1;
    for (const character of line) {
      let width = character === "\t" ? 8 - (columns % 8) : Bun.stringWidth(character);
      if (columns > 0 && columns + width > maxWidth) {
        lineRows += 1;
        columns = 0;
        width = character === "\t" ? 8 : Bun.stringWidth(character);
      }
      columns += width;
    }
    rows += lineRows;
  }
  return rows;
}

function createSession(renderer: CliRenderer, options: TuiAppOptions): Session {
  // Never touch a renderer that is already gone (e.g. destroyed by the
  // caller before runTuiApp resumed): no listeners, no root, no render.
  if (renderer.isDestroyed) return { promise: Promise.resolve(), finishOnce: () => {} };

  let finishOnce: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    const ctx = renderer as unknown as import("@opentui/core").RenderContext;
    const textMeasure = createTextMeasure(ctx);
    // Also release metrics if initialization throws before finishOnce is installed.
    renderer.once(CliRenderEvents.DESTROY, textMeasure.dispose);
    let theme: Theme = options.theme;
    let palette = resolveThemePalette(theme);
    let syntaxStyle = syntaxStyleForTheme(palette, renderer.nativeScene);
    const syntaxParsers = new ParserCache({ downloads: options.syntaxDownloads ?? false });
    const syntaxRequested = new Set<string>();
    const root = new BoxRenderable(ctx, {
      id: "revu-tui-root",
      width: "100%",
      height: "100%",
      flexDirection: "column",
      backgroundColor: palette.bg,
    });
    renderer.root.add(root);
    const content = new BoxRenderable(ctx, {
      id: "revu-tui-content",
      flexGrow: 1,
      flexDirection: "column",
      width: "100%",
      maxWidth: 160,
      alignSelf: "center",
      overflow: "hidden",
    });
    const footer = new TextRenderable(ctx, {
      id: "revu-tui-footer",
      content: GLOBAL_HINTS,
      fg: palette.muted,
      bg: palette.bg,
      height: FOOTER_ROWS,
      flexShrink: 0,
      width: "100%",
      maxWidth: 160,
      alignSelf: "center",
      textAlign: "center",
      wrapMode: "none",
      truncate: true,
    });
    root.add(content);
    root.add(footer);

    let screen: Screen = options.initialRun ? "progress" : "dashboard";
    const cameFromDashboard = !options.initialRun;
    let learningsCameFrom: Screen = "dashboard";
    let helpOpen = false;
    let dashboardSelected = 0;
    let dashboardScroll = 0;
    let dashboardModel: DashboardModel = options.dashboard;
    let openRunError: string | undefined;
    let dashboardRefreshError: string | undefined;
    let currentRun: RunViewModel | undefined = options.initialRun;
    let runError: string | undefined;
    let unsubscribeRun: (() => void) | undefined;
    let unsubscribeDashboard: (() => void) | undefined;
    let findingsSelected = 0;
    let findingsFilter: FindingsFilter = {};
    let filterInput: string | null = null;
    let findingsFocus: FindingsFocus = "list";
    let findingsListScroll = 0;
    let findingsDetailScroll = 0;
    let findingsExcerptScroll = 0;
    let readingFindingId: string | undefined;
    let detailMode: DetailMode = "full";
    let actionMessage: ActionMessage | undefined;
    let actionOpId = 0;
    // A single write in flight at a time for the deep-rerun action: nothing
    // else about rerun tracks a "stage", so this is its own overlap guard.
    let rerunPending = false;
    // The in-flight rerun's own AbortController, if any. Quitting (q/Ctrl-C)
    // signals abort on this before draining pendingMutations, so the
    // callback gets a chance to cancel/clean up instead of being abandoned.
    let rerunController: AbortController | undefined;
    let askController: AbortController | undefined;
    const pendingAsks = new Set<Promise<unknown>>();
    const detailCache = new Map<string, FindingDetailExtra>();
    const detailErrorCache = new Map<string, string>();
    // Triage: authoritative per-finding state, never assumed from a request.
    const triageCache = new Map<string, LoadedTriage>();
    const triageLoadErrorCache = new Map<string, string>();
    let triageStage: TriageStage = { kind: "idle" };
    let triageReceipt: TriageReceipt | undefined;
    let triageOpId = 0;
    let askStage: AskStage = { kind: "idle" };
    let askOpId = 0;
    // Learnings: one shared list of {learning, recordHash} pairs. The hash is
    // captured per record at load time and travels unchanged into edit/remove/
    // promote — never a shared/constant token, never refreshed mid-flow.
    let learningsList: LearningsListItem[] = [];
    let learningsRepo: string | undefined;
    let learningsRunId: string | undefined;
    let learningsSelected = 0;
    let learningsScroll = 0;
    let learningsLoadError: string | undefined;
    let learningsReady = false;
    let learningEditTarget: { item: LearningsListItem; repo: string; runId?: string } | undefined;
    let themePicker: ThemePickerOpen | undefined;
    let themePreTheme: Theme = theme;
    let themePickerScroll = 0;
    let themeOpId = 0;
    // Bound to the exact candidate name Enter was pressed for -- never a
    // bare boolean -- so moving the cursor to a different entry while that
    // preview is still in flight cannot cause the later selection to be
    // auto-persisted instead (a queued Enter is dropped, not retargeted).
    let themeApplyRequestedFor: string | undefined;
    // The last candidate name whose preview call has actually landed
    // (successfully) in this picker session, independent of what theme
    // name it resolved to -- lets applyThemeChoice tell "already resolved,
    // safe to persist" apart from "still needs a preview" even when an
    // environment override (NO_COLOR) makes the resolved theme's own name
    // differ from the requested candidate.
    let themeResolvedFor: string | undefined;
    // Once a resolved theme's name differs from what was requested, every
    // other candidate in this process resolves to that same theme too
    // (NO_COLOR forces monochrome regardless of name) -- cached so later
    // cursor moves don't repeat a pointless async round-trip.
    let themeForcedName: string | undefined;
    let themeForcedTheme: Theme | undefined;

    // Every activation -- initial load, picker preview, apply, cancel, or a
    // failed-save rollback -- resets both the root background and the
    // persistent footer fg/bg to the new theme's own colors. Values are
    // always real RGBA (never omitted): a "default"-kind token still carries
    // an intent of "default", so switching into monochrome genuinely clears
    // whatever color the previous theme painted instead of leaving it stale.
    function setTheme(next: Theme): void {
      theme = next;
      palette = resolveThemePalette(next);
      syntaxStyle = syntaxStyleForTheme(palette, renderer.nativeScene);
      root.backgroundColor = palette.bg;
      footer.fg = palette.muted;
      footer.bg = palette.bg;
    }

    // "t" must never steal a literal "t" keystroke while the user is typing
    // into a free-text field (filter, learnings statement/pattern, triage
    // reject reason/proposal edit).
    function isTextInputActive(): boolean {
      if (filterInput !== null) return true;
      if (screen === "learnings" && learningsStage.kind === "edit-input") return true;
      if (triageStage.kind === "reason-input") return true;
      if (askStage.kind === "question") return true;
      if (triageStage.kind === "proposal-review" && triageStage.editingField) return true;
      return false;
    }

    function openThemePicker(): void {
      const port = options.themePicker;
      if (!port || port.names.length === 0) return;
      themeOpId += 1; // invalidate: a deferred preview from a prior session must never land in this one
      themeApplyRequestedFor = undefined;
      themeResolvedFor = undefined;
      themePreTheme = theme;
      themePickerScroll = 0;
      const selectedIndex = Math.max(0, port.names.indexOf(theme.name));
      themePicker = { names: port.names, selectedIndex, previewing: false, saving: false };
      render();
    }

    function restoreThemeAndClosePicker(): void {
      themeOpId += 1; // invalidate: nothing from this closed session may still land
      themeApplyRequestedFor = undefined;
      themeResolvedFor = undefined;
      setTheme(themePreTheme);
      themePicker = undefined;
    }

    // Cursor move: preview asynchronously, ignore stale completions (a later
    // move or apply already superseded this one), never blank the screen --
    // a failed preview leaves the last valid theme visible with a grounded
    // error alongside the list. If an Enter is waiting on this exact
    // resolution (themeApplyRequested), a successful landing persists it
    // immediately; a failed one never does.
    function previewTheme(index: number): void {
      const port = options.themePicker;
      if (!port || !themePicker) return;
      const name = themePicker.names[index];
      if (name === undefined) return;
      if (themeForcedName !== undefined && name !== themeForcedName && themeForcedTheme) {
        // Already proved (this session) that every non-forced candidate
        // resolves to the same theme -- e.g. NO_COLOR forces monochrome
        // regardless of name. Reuse that result instead of repeating a
        // preview round-trip that cannot render anything different.
        themeOpId += 1; // invalidate any real preview still in flight
        setTheme(themeForcedTheme);
        themeResolvedFor = name;
        themePicker = { ...themePicker, previewing: false };
        if (themeApplyRequestedFor === name) {
          themeApplyRequestedFor = undefined;
          applyThemeChoice();
          return;
        }
        render();
        return;
      }
      const opId = ++themeOpId;
      themePicker = {
        names: themePicker.names,
        selectedIndex: themePicker.selectedIndex,
        previewing: true,
        saving: themePicker.saving,
      };
      trackMutation(() => port.preview(name))
        .then((previewed) => {
          if (opId !== themeOpId || !themePicker || renderer.isDestroyed) return;
          if (previewed.name !== name && themeForcedName === undefined) {
            themeForcedName = previewed.name;
            themeForcedTheme = previewed;
          }
          setTheme(previewed);
          themeResolvedFor = name;
          themePicker = { ...themePicker, previewing: false };
          if (themeApplyRequestedFor === name) {
            themeApplyRequestedFor = undefined;
            applyThemeChoice();
            return;
          }
          render();
        })
        .catch((error: unknown) => {
          if (opId !== themeOpId || !themePicker || renderer.isDestroyed) return;
          if (themeApplyRequestedFor === name) themeApplyRequestedFor = undefined; // a failed resolution never calls persist
          if (themeResolvedFor === name) themeResolvedFor = undefined;
          themePicker = { ...themePicker, previewing: false, error: boundedError(error) };
          render();
        });
    }

    // Enter: persists only a candidate this session has actually resolved
    // successfully. If the currently selected name's preview is still in
    // flight, wait for it (setting themeApplyRequestedFor) instead of
    // persisting early. If no successful preview lands for it -- missing
    // because the initial selection was never re-previewed, or a prior
    // attempt failed -- re-resolve before persisting rather than trusting a
    // stale theme. Duplicate Enter while saving is blocked at the
    // key-handling layer and again here. Success activates that exact
    // candidate then closes; failure restores the exact pre-picker theme,
    // keeps the picker open with a visible error, and a retry revalidates
    // (re-previews) before persisting again.
    function applyThemeChoice(): void {
      const port = options.themePicker;
      if (!port || !themePicker || themePicker.saving) return;
      const name = themePicker.names[themePicker.selectedIndex];
      if (name === undefined) return;
      if (themePicker.previewing) {
        themeApplyRequestedFor = name;
        return;
      }
      if (themeResolvedFor !== name) {
        themeApplyRequestedFor = name;
        previewTheme(themePicker.selectedIndex);
        return;
      }
      const candidate = theme; // the exact object this session resolved for name
      const opId = ++themeOpId;
      themePicker = {
        names: themePicker.names,
        selectedIndex: themePicker.selectedIndex,
        previewing: themePicker.previewing,
        saving: true,
      };
      render();
      trackMutation(() => port.persist(name))
        .then(() => {
          if (opId !== themeOpId) return;
          setTheme(candidate);
          themePicker = undefined;
          if (!renderer.isDestroyed) render();
        })
        .catch((error: unknown) => {
          if (opId !== themeOpId) return;
          setTheme(themePreTheme);
          if (themeResolvedFor === name) themeResolvedFor = undefined; // rolled back: this candidate needs a fresh preview before retrying
          if (themePicker) themePicker = { ...themePicker, saving: false, error: boundedError(error) };
          if (!renderer.isDestroyed) render();
        });
    }
    let learningsReceipt: LearningsReceipt | undefined;
    let learningsStage: LearningsStage = { kind: "idle" };
    let learningsOpId = 0;
    let finished = false;
    // Once persistence starts (triage apply/undo, learnings edit/remove/
    // promote, rerun), its promise is tracked here so quitting drains every
    // in-flight write before resolving — no write races a closed DB, and a
    // committed receipt still reaches the screen before teardown.
    const pendingMutations = new Set<Promise<unknown>>();
    function trackMutation<T>(callback: () => Promise<T>): Promise<T> {
      const p = Promise.resolve().then(callback);
      pendingMutations.add(p);
      const clear = () => {
        pendingMutations.delete(p);
      };
      p.then(clear, clear);
      return p;
    }
    // Bumped whenever a different run becomes the active one (openRun, or the
    // initial run at session start). Async continuations captured under an
    // older generation are stale and must not touch state or render.
    let generation = 0;
    // True only while an external editor owns the terminal (`o`): render,
    // subscriptions, and key handling are all paused for real — not just a
    // screenMode flag — and always restored in a finally.
    let editorSuspended = false;

    function findingsSource(): readonly Finding[] {
      return currentRun?.state.findings ?? [];
    }

    function contentRows(): number {
      return Math.max(1, renderer.height - FOOTER_ROWS);
    }

    /** The repository the UI currently has selected: the open run's repo on
     * Progress/Findings, or the highlighted dashboard row's repo otherwise.
     * Never a backend-picked default. */
    function currentRepo(): string | undefined {
      if ((screen === "findings" || screen === "progress") && currentRun?.state.run) {
        return currentRun.state.run.repo;
      }
      if (dashboardModel.runs.length > 0) {
        return dashboardModel.runs[clampIndex(dashboardSelected, dashboardModel.runs.length)]?.repo;
      }
      return undefined;
    }

    function resetTriageForSelection(): void {
      triageStage = { kind: "idle" };
      triageReceipt = undefined;
      triageOpId += 1;
    }

    function renderLinesInto(box: BoxRenderable, lines: Line[]): void {
      for (const child of box.getChildren()) {
        box.remove(child);
        child.destroyRecursively();
      }
      for (const line of lines) {
        const attrs = (line.bold ? TextAttributes.BOLD : 0) | (line.dim ? TextAttributes.DIM : 0);
        const opts: Record<string, unknown> = {
          content: line.text.length > 0 ? line.text : " ",
          attributes: attrs || TextAttributes.NONE,
          width: "100%",
          fg: palette[line.fg ?? "fg"],
        };
        if (line.bg !== undefined) opts.bg = palette[line.bg];
        box.add(new TextRenderable(ctx, opts as unknown as import("@opentui/core").TextOptions));
      }
    }

    function needsFindingCue(): boolean {
      const background = palette.bg;
      const finding = palette.finding_bg;
      // Terminal defaults have unknown physical colours; retain the cue conservatively.
      if (background.intent === "default" || finding.intent === "default") return true;
      const sample = (color: RGBA) => {
        const [r = 0, g = 0, b = 0] = color.toInts();
        return { kind: "rgb" as const, r, g, b };
      };
      return findingBackgroundSeparation(sample(background), sample(finding)) < 0.05;
    }
    function createCodeBlock(
      source: string,
      filetype: string,
      startLine: number,
      width: number,
      height: number,
      reportedRange?: { start: number; end: number },
    ): { code: CodeRenderable; row: LineNumberRenderable } | undefined {
      let code: CodeRenderable | undefined;
      try {
        code = new CodeRenderable(ctx, {
          content: source,
          filetype,
          syntaxStyle,
          conceal: false,
          wrapMode: "char",
          fg: palette.fg,
          bg: RGBA.fromValues(0, 0, 0, 0),
          width: Math.max(1, width - 6),
          height,
        });
        const row = new LineNumberRenderable(ctx, {
          target: code,
          fg: palette.muted,
          bg: palette.bg,
          lineNumberOffset: startLine - 1,
          paddingRight: 1,
          lineColors: new Map(
            source
              .split(/\r\n|\r|\n/)
              .flatMap((_, i) =>
                reportedRange && startLine + i >= reportedRange.start && startLine + i <= reportedRange.end
                  ? [[i, { gutter: palette.finding_bg, content: palette.finding_bg }] as const]
                  : [],
              ),
          ),
          lineSigns: needsFindingCue()
            ? new Map(
                source
                  .split(/\r\n|\r|\n/)
                  .flatMap((_, i) =>
                    reportedRange &&
                    startLine + i >= reportedRange.start &&
                    startLine + i <= reportedRange.end
                      ? [[i, { after: "▸", afterColor: palette.fg }] as const]
                      : [],
                  ),
              )
            : new Map(),
        });
        return { code, row };
      } catch {
        code?.destroyRecursively();
        return undefined;
      }
    }

    function fetchDetail(finding: Finding): void {
      if (detailCache.has(finding.id) || detailErrorCache.has(finding.id)) return;
      const loadDetail = options.callbacks.onFetchFindingDetail;
      if (!loadDetail) return;
      const gen = generation;
      detailCache.set(finding.id, { loading: true });
      Promise.resolve()
        .then(() => loadDetail.call(options.callbacks, finding))
        .then((result) => {
          if (finished || gen !== generation || renderer.isDestroyed) return;
          detailCache.set(finding.id, { ...result, loading: false });
          render();
        })
        .catch((error: unknown) => {
          if (finished || gen !== generation || renderer.isDestroyed) return;
          detailCache.delete(finding.id);
          detailErrorCache.set(finding.id, boundedError(error));
          render();
        });
    }

    function fetchTriage(finding: Finding): void {
      if (!currentRun) return;
      if (triageCache.has(finding.id) || triageLoadErrorCache.has(finding.id)) return;
      if (!options.callbacks.onTriage) return;
      const triage = options.callbacks.onTriage;
      const ref: TriageFindingRef = { runId: currentRun.runId, id: finding.id };
      const gen = generation;
      const opId = ++triageOpId;
      trackMutation(() => triage.loadTriage(ref))
        .then((loaded) => {
          if (finished || gen !== generation || opId !== triageOpId || renderer.isDestroyed) return;
          triageCache.set(finding.id, loaded);
          render();
        })
        .catch((error: unknown) => {
          if (finished || gen !== generation || opId !== triageOpId || renderer.isDestroyed) return;
          triageLoadErrorCache.set(finding.id, boundedError(error));
          render();
        });
    }

    function finishTriageReceipt(
      triage: TriageCallbacks,
      ref: TriageFindingRef,
      receipt: TriageReceipt,
    ): void {
      triageStage = { kind: "idle" };
      triageReceipt = receipt;
      if (receipt.status === "conflict") {
        // The cached revision we sent was stale — evict it so the next
        // render's fetchTriage re-loads the authoritative state instead of
        // the UI silently retrying the same expectedRevision and repeating
        // this same conflict.
        triageCache.delete(ref.id);
        triageLoadErrorCache.delete(ref.id);
      }
      if (!renderer.isDestroyed) render();
      if (receipt.status !== "committed") return;
      // Never optimistic: re-load the authoritative state after a committed
      // write instead of assuming the outcome/revision we just sent.
      const opId = ++triageOpId;
      trackMutation(() => triage.loadTriage(ref))
        .then((loaded) => {
          if (finished || opId !== triageOpId || renderer.isDestroyed) return;
          triageCache.set(ref.id, loaded);
          render();
        })
        .catch((error: unknown) => {
          if (finished || opId !== triageOpId || renderer.isDestroyed) return;
          triageLoadErrorCache.set(ref.id, boundedError(error));
          render();
        });
    }

    /** Undo is session-level: the receipt names whichever finding it
     * actually restored, which can differ from `requestedRef` (the finding
     * selected when `u` was pressed). Never assumes they're the same. */
    function finishUndoReceipt(
      triage: TriageCallbacks,
      requestedRef: TriageFindingRef,
      receipt: TriageReceipt,
    ): void {
      triageStage = { kind: "idle" };
      triageReceipt = receipt;
      if (receipt.status === "committed" && receipt.affected) {
        actionMessage = { text: undoStatusMessage(receipt.affected), ok: true };
      }
      if (!renderer.isDestroyed) render();
      if (receipt.status !== "committed") return;
      const affectedRef: TriageFindingRef = receipt.affected
        ? { runId: receipt.affected.runId, id: receipt.affected.findingId }
        : requestedRef;
      // Never optimistic, and never assumes the selected finding is the one
      // undo affected: refresh the authoritative state for whichever finding
      // the receipt actually names, even if it isn't the one on screen —
      // so revisiting it later shows the restored state without a restart.
      const opId = ++triageOpId;
      trackMutation(() => triage.loadTriage(affectedRef))
        .then((loaded) => {
          if (finished || opId !== triageOpId || renderer.isDestroyed) return;
          triageCache.set(affectedRef.id, loaded);
          triageLoadErrorCache.delete(affectedRef.id);
          render();
        })
        .catch((error: unknown) => {
          if (finished || opId !== triageOpId || renderer.isDestroyed) return;
          // Refresh failure is secondary — the undo itself already
          // committed; this only leaves the cached view of the affected
          // finding stale until revisited, never relabels the undo failed.
          triageLoadErrorCache.set(affectedRef.id, boundedError(error));
          render();
        });
    }

    function applyOutcome(
      triage: TriageCallbacks,
      ref: TriageFindingRef,
      outcome: TriageOutcome,
      expectedRevision: number,
      proposal?: TriageLearningProposal,
    ): void {
      triageStage = { kind: "applying" };
      render();
      const opId = ++triageOpId;
      trackMutation(() =>
        triage.applyTriage({ finding: ref, outcome, expectedRevision, ...(proposal ? { proposal } : {}) }),
      )
        .then((receipt) => {
          if (opId !== triageOpId || renderer.isDestroyed) return;
          finishTriageReceipt(triage, ref, receipt);
        })
        .catch((error: unknown) => {
          if (opId !== triageOpId || renderer.isDestroyed) return;
          triageStage = { kind: "idle" };
          triageReceipt = { status: "failed", message: boundedError(error) };
          render();
        });
    }

    /** `ref` only resolves which repo/session to undo within — undo is
     * session-level, never targeted at `ref`, so no expectedRevision (there
     * is nothing for the selected finding's revision to be a CAS token
     * against) and no triage-state preload is needed before requesting it. */
    function applyUndo(triage: TriageCallbacks, ref: TriageFindingRef): void {
      triageStage = { kind: "undoing" };
      render();
      const opId = ++triageOpId;
      trackMutation(() => triage.undoLast({ finding: ref }))
        .then((receipt) => {
          if (opId !== triageOpId || renderer.isDestroyed) return;
          finishUndoReceipt(triage, ref, receipt);
        })
        .catch((error: unknown) => {
          if (opId !== triageOpId || renderer.isDestroyed) return;
          triageStage = { kind: "idle" };
          triageReceipt = { status: "failed", message: boundedError(error) };
          render();
        });
    }

    function startTriage(intent: "accept" | "dispute" | "reject" | "undo", finding: Finding): void {
      const triage = options.callbacks.onTriage;
      if (!triage || !currentRun) {
        actionMessage = { text: "Triage is not available.", ok: false };
        render();
        return;
      }
      const ref: TriageFindingRef = { runId: currentRun.runId, id: finding.id };
      if (intent === "undo") {
        applyUndo(triage, ref);
        return;
      }
      const proceed = (loaded: LoadedTriage): void => {
        if (intent === "reject") {
          triageStage = { kind: "reason-input", input: "" };
          render();
          return;
        }
        applyOutcome(triage, ref, intent === "accept" ? "accepted" : "question", loaded.revision);
      };
      const cached = triageCache.get(finding.id);
      if (cached) {
        proceed(cached);
        return;
      }
      triageStage = { kind: "loading", intent };
      render();
      const opId = ++triageOpId;
      trackMutation(() => triage.loadTriage(ref))
        .then((loaded) => {
          if (finished || opId !== triageOpId || renderer.isDestroyed) return;
          triageCache.set(finding.id, loaded);
          proceed(loaded);
        })
        .catch((error: unknown) => {
          if (finished || opId !== triageOpId || renderer.isDestroyed) return;
          triageStage = { kind: "idle" };
          triageLoadErrorCache.set(finding.id, boundedError(error));
          render();
        });
    }

    function submitReasonInput(finding: Finding, reason: string): void {
      const triage = options.callbacks.onTriage;
      if (!triage || !currentRun) return;
      const ref: TriageFindingRef = { runId: currentRun.runId, id: finding.id };
      triageStage = { kind: "proposing" };
      render();
      const opId = ++triageOpId;
      trackMutation(() => triage.proposeReject({ finding: ref, reason }))
        .then((proposal) => {
          if (finished || opId !== triageOpId || renderer.isDestroyed) return;
          triageStage = { kind: "proposal-review", proposal, editInput: "" };
          render();
        })
        .catch((error: unknown) => {
          if (finished || opId !== triageOpId || renderer.isDestroyed) return;
          triageStage = { kind: "idle" };
          triageReceipt = { status: "failed", message: boundedError(error) };
          render();
        });
    }

    function confirmProposal(
      finding: Finding,
      stage: Extract<TriageStage, { kind: "proposal-review" }>,
    ): void {
      const triage = options.callbacks.onTriage;
      if (!triage || !currentRun) return;
      const loaded = triageCache.get(finding.id);
      if (!loaded) {
        triageStage = { kind: "idle" };
        render();
        return;
      }
      const ref: TriageFindingRef = { runId: currentRun.runId, id: finding.id };
      applyOutcome(triage, ref, "rejected", loaded.revision, stage.proposal);
    }

    function copyFixPromptSelected(finding: Finding): void {
      if (!currentRun) return;
      if (!options.callbacks.onSystem) {
        actionMessage = { text: "Copy fix prompt is not available.", ok: false };
        render();
        return;
      }
      const runId = currentRun.runId;
      const opId = ++actionOpId;
      options.callbacks.onSystem
        .copyFixPrompt({ runId, id: finding.id })
        .then((receipt) => {
          if (finished || opId !== actionOpId || renderer.isDestroyed) return;
          const suffix = receipt.destination ? `: ${receipt.destination}` : "";
          actionMessage =
            receipt.status === "committed"
              ? { text: `Fix prompt copied${suffix}.`, ok: true }
              : { text: `Fix prompt: ${receipt.message ?? "failed"}`, ok: false };
          render();
        })
        .catch((error: unknown) => {
          if (finished || opId !== actionOpId || renderer.isDestroyed) return;
          actionMessage = { text: `Fix prompt: ${boundedError(error)}`, ok: false };
          render();
        });
    }

    /** Exactly one request for every verified finding — never a per-finding
     * loop. The callback reports how many it actually copied and where. */
    function copyFixPromptAllVerified(): void {
      if (!currentRun) return;
      const system = options.callbacks.onSystem;
      if (!system) {
        actionMessage = { text: "Copy fix prompt is not available.", ok: false };
        render();
        return;
      }
      const runId = currentRun.runId;
      const verified = findingsSource().filter((f) => f.verdict === "real");
      if (verified.length === 0) {
        actionMessage = { text: "No verified findings to copy.", ok: false };
        render();
        return;
      }
      const opId = ++actionOpId;
      system
        .copyFixPromptAll({ runId, ids: verified.map((f) => f.id) })
        .then((receipt) => {
          if (finished || opId !== actionOpId || renderer.isDestroyed) return;
          const count = receipt.count ?? verified.length;
          const suffix = receipt.destination ? `: ${receipt.destination}` : "";
          actionMessage =
            receipt.status === "committed"
              ? { text: `Copied ${count} fix prompt${count === 1 ? "" : "s"}${suffix}.`, ok: true }
              : { text: `Copy fix prompts: ${receipt.message ?? "failed"}`, ok: false };
          render();
        })
        .catch((error: unknown) => {
          if (finished || opId !== actionOpId || renderer.isDestroyed) return;
          actionMessage = { text: `Copy fix prompts: ${boundedError(error)}`, ok: false };
          render();
        });
    }

    /** `o`: real exclusive terminal ownership via OpenTUI's own
     * `renderer.suspend()`/`resume()` — raw mode, the native renderer, mouse,
     * and the stdin protocol listener are all released for the duration of
     * the callback and restored in a finally, not a screenMode/stdin-pause
     * substitute. Key handling and render are additionally frozen via
     * `editorSuspended`, and the live run subscription is torn down and only
     * restored afterward if it existed — on success, failure, or teardown
     * mid-call. */
    function openInEditor(finding: Finding): void {
      if (!options.callbacks.onOpenInEditor) {
        actionMessage = { text: "Editor is not available.", ok: false };
        render();
        return;
      }
      const openEditor = options.callbacks.onOpenInEditor;
      const opId = ++actionOpId;
      const wasSubscribed = unsubscribeRun !== undefined;
      const runId = currentRun?.runId;
      const gen = generation;
      unsubscribeRun?.();
      unsubscribeRun = undefined;
      editorSuspended = true;
      Promise.resolve()
        .then(() => renderer.suspend())
        .then(() => {
          if (renderer.isDestroyed) return;
          return openEditor(finding);
        })
        .then((result) => {
          if (!result || opId !== actionOpId || renderer.isDestroyed) return;
          actionMessage = result.opened
            ? { text: `Opened in editor${result.path ? `: ${result.path}` : ""}.`, ok: true }
            : { text: result.message ? `Editor: ${result.message}` : "Editor did not open.", ok: false };
        })
        .catch((error: unknown) => {
          if (opId !== actionOpId || renderer.isDestroyed) return;
          actionMessage = { text: `Editor error: ${boundedError(error)}`, ok: false };
        })
        .finally(async () => {
          if (renderer.isDestroyed) {
            editorSuspended = false;
            return;
          }
          await renderer.resume();
          editorSuspended = false;
          if (wasSubscribed && runId && gen === generation && !currentRun?.state.terminal) {
            subscribeToRun(runId, gen);
          }
          render();
        })
        .catch((error: unknown) => {
          editorSuspended = false;
          if (renderer.isDestroyed) return;
          actionMessage = { text: `Editor restore error: ${boundedError(error)}`, ok: false };
          render();
        });
    }

    function rerunSelected(finding: Finding): void {
      if (!currentRun) return;
      if (!options.callbacks.onRerun) {
        actionMessage = { text: "Rerun is not available in this build.", ok: false };
        render();
        return;
      }
      if (rerunPending) return; // one rerun at a time — never overlapped
      const rerun = options.callbacks.onRerun;
      const run = currentRun;
      rerunPending = true;
      const controller = new AbortController();
      rerunController = controller;
      const opId = ++actionOpId;
      actionMessage = { text: "Rerunning…", ok: true };
      render();
      trackMutation(() => rerun.rerunChunk({ runId: run.runId, id: finding.id, signal: controller.signal }))
        .then((receipt) => {
          rerunPending = false;
          if (rerunController === controller) rerunController = undefined;
          if (opId !== actionOpId || renderer.isDestroyed) return;
          const suffix = receipt.message ? ` — ${receipt.message}` : "";
          actionMessage = { text: `Rerun ${receipt.status}${suffix}`, ok: receipt.status === "committed" };
          render();
        })
        .catch((error: unknown) => {
          rerunPending = false;
          if (rerunController === controller) rerunController = undefined;
          if (opId !== actionOpId || renderer.isDestroyed) return;
          actionMessage = controller.signal.aborted
            ? { text: "Rerun aborted.", ok: false }
            : { text: `Rerun error: ${boundedError(error)}`, ok: false };
          render();
        });
    }

    function abortAsk(): void {
      askOpId += 1;
      askController?.abort();
      askController = undefined;
      askStage = { kind: "idle" };
    }

    function startAsk(): void {
      if (!currentRun || askStage.kind !== "idle") return;
      if (!options.callbacks.onAsk) {
        actionMessage = { text: "Ask is not available.", ok: false };
        render();
        return;
      }
      askStage = { kind: "question", input: "" };
      render();
    }

    function submitAsk(finding: Finding, question: string): void {
      const ask = options.callbacks.onAsk;
      if (!currentRun || !ask || askStage.kind !== "question") return;
      const trimmed = question.trim();
      if (!trimmed) {
        askStage = { kind: "question", input: question, error: "question required" };
        render();
        return;
      }
      const controller = new AbortController();
      const opId = ++askOpId;
      askController = controller;
      askStage = { kind: "pending", question: trimmed, controller, opId };
      render();
      const promise = ask.ask({
        runId: currentRun.runId,
        id: finding.id,
        question: trimmed,
        signal: controller.signal,
      });
      pendingAsks.add(promise);
      promise.then(
        (receipt) => {
          pendingAsks.delete(promise);
          if (finished || renderer.isDestroyed || opId !== askOpId) return;
          askController = undefined;
          askStage = { kind: "result", receipt, scroll: 0, opId };
          render();
        },
        (error: unknown) => {
          pendingAsks.delete(promise);
          if (finished || renderer.isDestroyed || opId !== askOpId) return;
          askController = undefined;
          askStage = {
            kind: "result",
            opId,
            scroll: 0,
            receipt: {
              status: controller.signal.aborted ? "aborted" : "failed",
              message: controller.signal.aborted ? "ask aborted" : boundedError(error),
              answer: "",
              citations: [],
              dropped_citations: 0,
              uncited: true,
              answer_truncated: false,
              limitations: [],
              usage: {
                input: 0,
                cache_read: 0,
                cache_write: 0,
                output: 0,
                reasoning: 0,
                turns: 0,
              },
              cost_usd: 0,
              cost_complete: false,
            },
          };
          render();
        },
      );
    }

    function fetchLearnings(): void {
      const opId = ++learningsOpId;
      learningsReady = false;
      learningsList = [];
      learningsLoadError = undefined;
      learningEditTarget = undefined;
      const learnings = options.callbacks.onLearnings;
      if (!learnings) {
        learningsLoadError = "Learnings are not available.";
        render();
        return;
      }
      if (!learningsRepo) {
        learningsLoadError = "No repository selected.";
        render();
        return;
      }
      const repo = learningsRepo;
      learnings
        .loadLearnings({ repo, ...(learningsRunId ? { runId: learningsRunId } : {}) })
        .then((result) => {
          if (finished || opId !== learningsOpId || renderer.isDestroyed) return;
          learningsList = result.learnings;
          learningsLoadError = undefined;
          learningsReady = true;
          render();
        })
        .catch((error: unknown) => {
          if (finished || opId !== learningsOpId || renderer.isDestroyed) return;
          learningsLoadError = boundedError(error);
          render();
        });
    }

    function openLearnings(from: Screen): void {
      learningsCameFrom = from;
      learningsRepo = currentRepo();
      learningsRunId = from === "dashboard" ? undefined : currentRun?.runId;
      screen = "learnings";
      learningsSelected = 0;
      learningsScroll = 0;
      learningsStage = { kind: "idle" };
      learningsReceipt = undefined;
      fetchLearnings();
      render();
    }

    function finishLearningsReceipt(receipt: LearningsReceipt): void {
      learningsStage = { kind: "idle" };
      learningsReceipt = receipt;
      if (!renderer.isDestroyed) render();
      // Never optimistic: refresh the authoritative list after a commit.
      if (receipt.status === "committed") fetchLearnings();
    }

    function submitLearningEdit(statement: string, scope: LearningScope, pattern: string): void {
      const cb = options.callbacks.onLearnings;
      const target = learningEditTarget;
      if (!cb || !target) return;
      const trimmedStatement = statement.trim();
      const effectivePattern = defaultPatternForScope(scope, pattern);
      const patternError = validateLearningPattern(scope, effectivePattern);
      const error = trimmedStatement.length === 0 ? "Statement cannot be empty." : patternError;
      if (error) {
        learningsStage = {
          kind: "edit-input",
          field: trimmedStatement.length === 0 ? "statement" : "pattern",
          statement,
          scope,
          pattern: effectivePattern,
          error,
        };
        render();
        return;
      }
      learningsStage = { kind: "applying-edit" };
      render();
      const opId = ++learningsOpId;
      const { repo, runId, item } = target;
      trackMutation(() =>
        cb.editLearning({
          repo,
          ...(runId ? { runId } : {}),
          id: item.learning.id,
          statement: trimmedStatement,
          scope,
          pattern: effectivePattern,
          expectedRecordHash: item.recordHash,
        }),
      )
        .then((receipt) => {
          if (opId !== learningsOpId || renderer.isDestroyed) return;
          finishLearningsReceipt(receipt);
        })
        .catch((error: unknown) => {
          if (opId !== learningsOpId || renderer.isDestroyed) return;
          learningsStage = { kind: "idle" };
          learningsReceipt = { status: "failed", message: boundedError(error) };
          render();
        });
    }

    function submitLearningRemove(item: LearningsListItem): void {
      const cb = options.callbacks.onLearnings;
      if (!cb || !learningsRepo) return;
      learningsStage = { kind: "removing" };
      render();
      const opId = ++learningsOpId;
      const repo = learningsRepo;
      trackMutation(() =>
        cb.removeLearning({
          repo,
          ...(learningsRunId ? { runId: learningsRunId } : {}),
          id: item.learning.id,
          expectedSourceThread: item.learning.source.thread,
          expectedRecordHash: item.recordHash,
        }),
      )
        .then((receipt) => {
          if (opId !== learningsOpId || renderer.isDestroyed) return;
          finishLearningsReceipt(receipt);
        })
        .catch((error: unknown) => {
          if (opId !== learningsOpId || renderer.isDestroyed) return;
          learningsStage = { kind: "idle" };
          learningsReceipt = { status: "failed", message: boundedError(error) };
          render();
        });
    }

    function startPromotionPreview(item: LearningsListItem): void {
      const cb = options.callbacks.onLearnings;
      if (!cb || !learningsRepo) {
        learningsReceipt = { status: "failed", message: "Learnings are not available." };
        render();
        return;
      }
      learningsStage = { kind: "promotion-loading" };
      render();
      const opId = ++learningsOpId;
      cb.previewPromotion({
        repo: learningsRepo,
        ...(learningsRunId ? { runId: learningsRunId } : {}),
        id: item.learning.id,
      })
        .then((preview) => {
          if (finished || opId !== learningsOpId || renderer.isDestroyed) return;
          learningsStage = { kind: "promotion-preview", preview };
          render();
        })
        .catch((error: unknown) => {
          if (finished || opId !== learningsOpId || renderer.isDestroyed) return;
          learningsStage = { kind: "idle" };
          learningsReceipt = { status: "failed", message: boundedError(error) };
          render();
        });
    }

    function submitPromotionApply(item: LearningsListItem): void {
      const cb = options.callbacks.onLearnings;
      if (!cb || !learningsRepo) return;
      learningsStage = { kind: "promotion-applying" };
      render();
      const opId = ++learningsOpId;
      const repo = learningsRepo;
      trackMutation(() =>
        cb.applyPromotion({
          repo,
          ...(learningsRunId ? { runId: learningsRunId } : {}),
          id: item.learning.id,
        }),
      )
        .then((receipt) => {
          if (opId !== learningsOpId || renderer.isDestroyed) return;
          finishLearningsReceipt(receipt);
        })
        .catch((error: unknown) => {
          if (opId !== learningsOpId || renderer.isDestroyed) return;
          learningsStage = { kind: "idle" };
          learningsReceipt = { status: "failed", message: boundedError(error) };
          render();
        });
    }

    function startConflictsCheck(item: LearningsListItem): void {
      const cb = options.callbacks.onLearnings;
      if (!cb || !learningsRepo) {
        learningsReceipt = { status: "failed", message: "Learnings are not available." };
        render();
        return;
      }
      learningsStage = { kind: "conflicts-loading" };
      render();
      const opId = ++learningsOpId;
      cb.checkConflicts({
        repo: learningsRepo,
        ...(learningsRunId ? { runId: learningsRunId } : {}),
        id: item.learning.id,
      })
        .then((result) => {
          if (finished || opId !== learningsOpId || renderer.isDestroyed) return;
          learningsStage = { kind: "conflicts-result", result };
          render();
        })
        .catch((error: unknown) => {
          if (finished || opId !== learningsOpId || renderer.isDestroyed) return;
          learningsStage = { kind: "idle" };
          learningsReceipt = { status: "failed", message: boundedError(error) };
          render();
        });
    }

    function subscribeToRun(runId: string, gen: number): void {
      if (!options.callbacks.onSubscribeRun) return;
      unsubscribeRun = options.callbacks.onSubscribeRun(
        runId,
        (state) => {
          if (finished || gen !== generation) return;
          currentRun = { runId, state };
          // An empty snapshot (no run yet observed) must never clear a
          // startup error, regardless of whether it arrives before or after
          // the error — the failure stays visible until real progress lands.
          if (state.run || state.terminal) runError = undefined;
          render();
        },
        (error) => {
          if (finished || gen !== generation) return;
          runError = boundedError(error);
          render();
        },
      );
    }

    function renderFindingExcerpt(box: BoxRenderable, lines: Line[], width: number, height: number): void {
      const codeLine = lines.find((line) => line.code)?.code;
      if (!codeLine) {
        const rows = wrapLines(lines, width);
        findingsExcerptScroll = clampScroll(findingsExcerptScroll, rows.length, height);
        renderLinesInto(box, windowOf(rows, findingsExcerptScroll, height));
        return;
      }
      const block = codeLine.filetype
        ? createCodeBlock(
            codeLine.source,
            codeLine.filetype,
            codeLine.startLine,
            width,
            height,
            codeLine.reportedRange,
          )
        : undefined;
      if (!block) {
        const rows = wrapLines(
          codeLine.source.split(/\r\n|\r|\n/).map((text, i) => {
            const targeted =
              codeLine.reportedRange &&
              codeLine.startLine + i >= codeLine.reportedRange.start &&
              codeLine.startLine + i <= codeLine.reportedRange.end;
            return {
              text: `${String(codeLine.startLine + i).padEnd(5, " ")}${targeted && needsFindingCue() ? "▸" : " "}${text}`,
              fg: "fg" as ThemeToken,
              ...(targeted ? { bg: "finding_bg" as ThemeToken } : {}),
              bold: !!targeted && needsFindingCue(),
            };
          }),
          width,
        ).map((line) =>
          line.bg
            ? { ...line, text: line.text + " ".repeat(Math.max(0, width - textMeasure.measure(line.text))) }
            : line,
        );
        findingsExcerptScroll = clampScroll(findingsExcerptScroll, rows.length, height);
        renderLinesInto(box, windowOf(rows, findingsExcerptScroll, height));
        return;
      }
      findingsExcerptScroll = clampScroll(
        findingsExcerptScroll,
        codeDisplayRows(codeLine.source, width - 6),
        height,
      );
      block.code.scrollY = findingsExcerptScroll;
      box.add(block.row);
    }

    function clearChildren(box: BoxRenderable): void {
      for (const child of box.getChildren()) {
        box.remove(child);
        child.destroyRecursively();
      }
    }

    function appendPlainLines(box: BoxRenderable, lines: Line[]): void {
      for (const line of lines) {
        const attrs = (line.bold ? TextAttributes.BOLD : 0) | (line.dim ? TextAttributes.DIM : 0);
        const opts: Record<string, unknown> = {
          content: line.text.length > 0 ? line.text : " ",
          attributes: attrs || TextAttributes.NONE,
          width: "100%",
          fg: palette[line.fg ?? "fg"],
        };
        if (line.bg !== undefined) opts.bg = palette[line.bg];
        box.add(new TextRenderable(ctx, opts as unknown as import("@opentui/core").TextOptions));
      }
    }
    function render(): void {
      // Quit disposes render resources before asynchronous action cleanup drains.
      if (finished || renderer.isDestroyed) return;
      // A suspended editor owns the terminal exclusively: no repaint, ever,
      // regardless of the trigger (resize, subscription update, timer).
      if (editorSuspended) return;
      // Every screen and overlay inherits this same centered shell.
      const width = Math.min(renderer.width, 160);
      content.width = width;
      content.left = Math.floor((renderer.width - width) / 2);
      content.alignSelf = "flex-start";
      const pageWidth = width;
      const page = content;
      if (width < MIN_WIDTH) {
        renderLinesInto(content, [
          { text: `Terminal too narrow (min ${MIN_WIDTH} cols). Resize to continue.`, fg: "warning" },
        ]);
        footer.content = "q quit";
        return;
      }
      if (helpOpen) {
        renderLinesInto(content, windowOf(wrapLines(helpLines(), width), 0, contentRows()));
        footer.content = "esc / q / ?  close help";
        return;
      }
      if (themePicker) {
        const pickerGroups = themePickerRowLines(themePicker, theme).map((line) => wrapLines([line], width));
        const pickerRows = pickerGroups.flat();
        const pickerTotal = contentRows();
        // Reserve title and the selected marker/name before trailing status/errors.
        const selectedRows = Math.min(2, pickerGroups[themePicker.selectedIndex]?.length ?? 1);
        const statusBudget = Math.max(0, pickerTotal - 1 - selectedRows);
        const pickerStatus = statusBudget
          ? wrapLines(themePickerStatusLines(themePicker, theme), width).slice(-statusBudget)
          : [];
        const pickerAvailable = Math.max(0, pickerTotal - 1 - pickerStatus.length);
        const pickerSelectedRow = pickerGroups
          .slice(0, themePicker.selectedIndex)
          .reduce((count, rows) => count + rows.length, 0);
        themePickerScroll = keepVisible(
          themePickerScroll,
          pickerSelectedRow + Math.max(0, selectedRows - 1),
          pickerRows.length,
          pickerAvailable,
        );
        // The selected interval must start in view, including when moving up.
        themePickerScroll = Math.min(themePickerScroll, pickerSelectedRow);
        const pickerVisibleRows = windowOf(pickerRows, themePickerScroll, pickerAvailable);
        renderLinesInto(
          content,
          [themePickerTitleLine(), ...pickerVisibleRows, ...pickerStatus].slice(0, pickerTotal),
        );
        footer.content = themePickerHint(themePicker);
        return;
      }
      if (screen === "dashboard") {
        const errors: Line[] = [
          ...(openRunError
            ? [{ text: `Error: ${openRunError}`, fg: "error" as ThemeToken, bold: true }]
            : []),
          ...(dashboardRefreshError
            ? [{ text: `Dashboard error: ${dashboardRefreshError}`, fg: "error" as ThemeToken, bold: true }]
            : []),
        ];
        // Bounded/scrollable like findings: header and learnings footer
        // always show; the run list window keeps the selection visible.
        const dashHeader = wrapLines([...errors, ...dashboardHeaderLines(dashboardModel)], pageWidth);
        const dashFooter = wrapLines(dashboardFooterLines(dashboardModel), pageWidth);
        const dashRows = dashboardRunRows(dashboardModel, dashboardSelected, pageWidth);
        const dashTotal = contentRows();
        const dashReserved = dashHeader.length + dashFooter.length;
        const dashRemaining = Math.max(1, dashTotal - dashReserved);
        const dashRowsWindow = Math.max(1, Math.min(Math.max(dashRows.length, 1), dashRemaining));
        const dashSelected = clampIndex(dashboardSelected, dashboardModel.runs.length);
        dashboardScroll = keepVisible(dashboardScroll, dashSelected, dashRows.length, dashRowsWindow);
        const dashVisibleRows =
          dashRows.length > 0 ? windowOf(dashRows, dashboardScroll, dashRowsWindow) : [];
        renderLinesInto(page, [...dashHeader, ...dashVisibleRows, ...dashFooter]);
        footer.content = `${GLOBAL_HINTS}  l learnings`;
        return;
      }
      if (screen === "progress") {
        const state = currentRun?.state;
        const errorLine: Line[] = runError
          ? [{ text: `Run error: ${runError}`, fg: "error", bold: true }]
          : [];
        const errorBudget = Math.min(contentRows(), Math.max(1, contentRows() - 3));
        const errorRows = wrapLines(errorLine, pageWidth, textMeasure.measure).slice(0, errorBudget);
        renderLinesInto(page, [
          ...errorRows,
          ...(state
            ? progressLines(state, pageWidth, contentRows() - errorRows.length, textMeasure.measure)
            : [{ text: "No run selected.", fg: "warning" as ThemeToken }]),
        ]);
        footer.content = `${cameFromDashboard ? "q back  " : "q quit  "}enter findings  ?  help`;
        return;
      }
      if (screen === "learnings") {
        if (learningsStage.kind !== "idle") {
          const selectedItem = learningsList[clampIndex(learningsSelected, learningsList.length)];
          let body: Line[];
          if (learningsStage.kind === "loading") body = [{ text: "Loading…", fg: "muted" }];
          else if (learningsStage.kind === "edit-input")
            body = learningEditTarget
              ? editLearningLines(learningEditTarget.item.learning, learningsStage)
              : [];
          else if (learningsStage.kind === "applying-edit") body = [{ text: "Saving edit…", fg: "muted" }];
          else if (learningsStage.kind === "remove-confirm")
            body = selectedItem ? removeConfirmLines(selectedItem.learning) : [];
          else if (learningsStage.kind === "removing") body = [{ text: "Removing…", fg: "muted" }];
          else if (learningsStage.kind === "promotion-loading")
            body = [{ text: "Loading promotion preview…", fg: "muted" }];
          else if (learningsStage.kind === "promotion-preview")
            body = promotionPreviewLines(learningsStage.preview);
          else if (learningsStage.kind === "promotion-applying")
            body = [{ text: "Applying promotion…", fg: "muted" }];
          else if (learningsStage.kind === "conflicts-loading")
            body = [{ text: "Checking conflicts…", fg: "muted" }];
          else body = conflictsLines(learningsStage.result);
          const modalLines = wrapLines(
            [{ text: "revu — learnings", fg: "heading", bold: true }, { text: "" }, ...body],
            width,
          );
          renderLinesInto(content, windowOf(modalLines, 0, contentRows()));
          footer.content = isLearningsPersisting(learningsStage)
            ? "writing… q quit (waits for the write)  esc has no effect"
            : "esc cancel";
          return;
        }
        const lErrors: Line[] = [
          ...(learningsLoadError
            ? [{ text: `Learnings error: ${learningsLoadError}`, fg: "error" as ThemeToken, bold: true }]
            : []),
          ...(learningsReceipt ? [learningsReceiptLine(learningsReceipt)] : []),
        ];
        const lHeader = wrapLines([...lErrors, ...learningsHeaderLines()], width);
        const lLearnings = learningsList.map((item) => item.learning);
        const lRows = learningsRowLines(lLearnings, learningsSelected, width);
        const lTotal = contentRows();
        const lRemaining = Math.max(1, lTotal - lHeader.length);
        const lWindow = Math.max(1, Math.min(Math.max(lRows.length, 1), lRemaining));
        const lSelected = clampIndex(learningsSelected, learningsList.length);
        learningsScroll = keepVisible(learningsScroll, lSelected, lRows.length, lWindow);
        const lVisible = lRows.length > 0 ? windowOf(lRows, learningsScroll, lWindow) : [];
        renderLinesInto(content, [...lHeader, ...lVisible]);
        footer.content = "q back  j/k move  e edit  x remove  p promote  c conflicts  ?  help";
        return;
      }
      // findings — height-aware: list keeps the selection visible, detail
      // pane scrolls independently; both windows are recomputed every render
      // so resizes and content changes never silently overflow the terminal.
      const list = visibleFindings(findingsSource(), findingsFilter);
      const selected = clampIndex(findingsSelected, list.length);
      findingsSelected = selected;
      const selectedFinding = list[selected];
      if (selectedFinding) {
        fetchDetail(selectedFinding);
        fetchTriage(selectedFinding);
      }
      if (askStage.kind !== "idle") {
        const askLines = wrapLines(askModalLines(askStage, selectedFinding), width, textMeasure.measure);
        if (askStage.kind === "result") {
          const scroll = clampScroll(askStage.scroll, askLines.length, contentRows());
          askStage = { ...askStage, scroll };
          renderLinesInto(content, windowOf(askLines, scroll, contentRows()));
          footer.content = "j/k scroll  esc close  q back";
        } else {
          renderLinesInto(content, windowOf(askLines, 0, contentRows()));
          footer.content =
            askStage.kind === "pending" ? "esc abort  q back  ctrl-c quit" : "enter submit  esc cancel";
        }
        return;
      }
      if (triageStage.kind !== "idle") {
        const modalLines = wrapLines(
          [
            { text: "revu — triage", fg: "heading", bold: true },
            { text: "" },
            ...triageModalLines(triageStage),
          ],
          width,
        );
        renderLinesInto(content, windowOf(modalLines, 0, contentRows()));
        footer.content = triageModalHint(triageStage);
        return;
      }
      const runErrorLines: Line[] = runError
        ? [{ text: `Run error: ${runError}`, fg: "error", bold: true }]
        : [];
      const triageLines: Line[] = [
        ...(selectedFinding && triageLoadErrorCache.has(selectedFinding.id)
          ? [
              {
                text: `Triage error: ${triageLoadErrorCache.get(selectedFinding.id)}`,
                fg: "error" as ThemeToken,
                bold: true,
              },
            ]
          : []),
        ...(triageReceipt ? [triageReceiptLine(triageReceipt)] : []),
        ...(actionMessage
          ? [
              {
                text: actionMessage.text,
                fg: (actionMessage.ok ? "success" : "error") as ThemeToken,
                bold: true,
              },
            ]
          : []),
      ];
      const detailOutcomeLineArr = (() => {
        if (!selectedFinding) return [];
        const loaded = triageCache.get(selectedFinding.id);
        if (!loaded) return [];
        const line = triageOutcomeLine(loaded.outcome);
        return line ? [line] : [];
      })();
      const header: Line[] = [
        ...runErrorLines,
        ...detailOutcomeLineArr,
        ...triageLines,
        ...findingsHeaderLines(findingsFilter, filterInput),
      ];
      const headerRows = wrapLines(header, Math.min(width, 160));
      const available = Math.max(0, contentRows() - headerRows.length);
      const layout = findingsLayout(width, available, list.length);
      if (!layout.usable) {
        const message: Line = { text: "Terminal too short. Resize to continue.", fg: "warning" };
        renderLinesInto(content, [message, ...windowOf(headerRows, 0, Math.max(0, contentRows() - 1))]);
        footer.content = "q back  ? help";
        return;
      }
      const { workspaceWidth, wide, paneWidth, short, listRows, readingRows, excerptRows, detailRows } =
        layout;
      if (readingFindingId !== selectedFinding?.id) {
        readingFindingId = selectedFinding?.id;
        findingsDetailScroll = 0;
        findingsExcerptScroll = 0;
      }
      const rows = list.map((finding, i) =>
        findingRowLine(finding, i === selected, false, wide ? 44 : workspaceWidth),
      );
      findingsListScroll = keepVisible(findingsListScroll, selected, rows.length, listRows);
      const visibleRows = rows.length
        ? windowOf(rows, findingsListScroll, listRows)
        : [{ text: "No findings match." }];
      const extra = selectedFinding ? detailCache.get(selectedFinding.id) : undefined;
      const detected = selectedFinding ? filetypeForPath(selectedFinding.file) : undefined;
      const builtIn =
        detected && ["javascript", "typescript", "typescriptreact", "markdown", "zig"].includes(detected);
      const parserReady = detected && (builtIn || syntaxParsers.isReady(detected));
      if (detected && !builtIn && !syntaxRequested.has(detected)) {
        syntaxRequested.add(detected);
        void syntaxParsers
          .ensure(detected)
          .then((ready) => {
            if (ready && !finished && !renderer.isDestroyed) render();
          })
          .catch(() => {});
      }
      const explanation = selectedFinding
        ? detailLines(selectedFinding, extra, paneWidth, detailMode, false)
        : [{ text: "No findings match the current filter." }];
      const excerpt: Line[] = extra?.loading
        ? [{ text: "Loading excerpt…", fg: "muted" }]
        : extra?.error
          ? [{ text: `Excerpt error: ${extra.error}`, fg: "error" }]
          : extra?.excerpt
            ? [
                {
                  text: extra.excerpt.text,
                  code: {
                    source: extra.excerpt.text,
                    startLine: extra.excerpt.startLine,
                    filetype: parserReady ? detected : "",
                    ...(selectedFinding
                      ? {
                          reportedRange: {
                            start: selectedFinding.line,
                            end: selectedFinding.end_line ?? selectedFinding.line,
                          },
                        }
                      : {}),
                  },
                },
              ]
            : [{ text: "No excerpt available.", fg: "muted" }];
      const detailError = selectedFinding ? detailErrorCache.get(selectedFinding.id) : undefined;
      if (detailError) explanation.unshift({ text: `Error loading detail: ${detailError}`, fg: "error" });
      clearChildren(content);
      const workspace = new BoxRenderable(ctx, {
        width: workspaceWidth,
        height: contentRows(),
        left: 0,
        flexDirection: "column",
      });
      content.add(workspace);
      appendPlainLines(workspace, headerRows);
      const body = new BoxRenderable(ctx, {
        width: workspaceWidth,
        height: available,
        flexDirection: wide ? "row" : "column",
      });
      workspace.add(body);
      const listBox = new BoxRenderable(ctx, {
        width: wide ? 44 : workspaceWidth,
        height: wide ? available : listRows + 1,
        flexDirection: "column",
        flexShrink: 0,
      });
      body.add(listBox);
      appendPlainLines(listBox, [
        {
          text: `${findingsFocus === "list" ? "▸ Findings (focused)" : "Findings"} · ${list.length ? selected + 1 : 0}/${list.length}`,
          bold: findingsFocus === "list",
        },
        ...visibleRows,
      ]);
      if (wide) body.add(new BoxRenderable(ctx, { width: 2, height: available, flexShrink: 0 }));
      const reading = new BoxRenderable(ctx, {
        width: paneWidth,
        height: readingRows,
        flexDirection: "column",
        flexShrink: 0,
      });
      body.add(reading);
      if (!short || findingsFocus !== "excerpt") {
        appendPlainLines(reading, [
          {
            text: findingsFocus === "detail" ? "▸ Detail (focused)" : "Detail",
            bold: findingsFocus === "detail",
          },
        ]);
        const detailBox = new BoxRenderable(ctx, {
          width: paneWidth,
          height: detailRows,
          flexDirection: "column",
          flexShrink: 0,
        });
        reading.add(detailBox);
        const detailWrapped = wrapLines(explanation, Math.min(paneWidth, 88));
        findingsDetailScroll = clampScroll(findingsDetailScroll, detailWrapped.length, detailRows);
        appendPlainLines(detailBox, windowOf(detailWrapped, findingsDetailScroll, detailRows));
      }
      if (!short || findingsFocus === "excerpt") {
        appendPlainLines(reading, [
          {
            text: findingsFocus === "excerpt" ? "▸ Excerpt (focused)" : "Excerpt",
            bold: findingsFocus === "excerpt",
          },
        ]);
        const excerptBox = new BoxRenderable(ctx, {
          width: paneWidth,
          height: Math.max(1, excerptRows),
          flexDirection: "column",
          flexShrink: 0,
        });
        reading.add(excerptBox);
        renderFindingExcerpt(excerptBox, excerpt, paneWidth, Math.max(1, excerptRows));
      }
      const nextFocus = findingsFocus === "list" ? "detail" : findingsFocus === "detail" ? "excerpt" : "list";
      footer.content =
        filterInput !== null
          ? "enter apply  esc cancel"
          : width < 110
            ? `q back  tab→${nextFocus}  j/k move/scroll  / filter  ? help`
            : `q back  tab→${nextFocus}  j/k scroll  a/d/r/u triage  A ask  f/F/o/R actions  e detail  l learnings  ? help`;
    }

    function openRun(runId: string): void {
      openRunError = undefined;
      const gen = ++generation;
      options.callbacks
        .onOpenRun(runId)
        .then((rv) => {
          if (finished || gen !== generation || renderer.isDestroyed) return;
          unsubscribeRun?.();
          unsubscribeRun = undefined;
          currentRun = rv;
          runError = undefined;
          detailCache.clear();
          detailErrorCache.clear();
          triageCache.clear();
          triageLoadErrorCache.clear();
          resetTriageForSelection();
          actionMessage = undefined;
          findingsSelected = 0;
          findingsFilter = {};
          findingsFocus = "list";
          findingsListScroll = 0;
          findingsDetailScroll = 0;
          if (!rv.state.terminal) subscribeToRun(runId, gen);
          screen = "progress";
          render();
        })
        .catch((error: unknown) => {
          if (finished || gen !== generation || renderer.isDestroyed) return;
          openRunError = boundedError(error);
          render();
        });
    }

    finishOnce = (): void => {
      if (finished) return;
      finished = true;
      syntaxParsers.dispose();
      textMeasure.dispose();
      themeOpId += 1; // invalidate: a deferred preview/persist from this session must never land after quit
      unsubscribeRun?.();
      unsubscribeRun = undefined;
      unsubscribeDashboard?.();
      unsubscribeDashboard = undefined;
      // Signal abort BEFORE draining: gives an in-flight rerun a chance to
      // cancel/clean up rather than being abandoned to run to completion.
      rerunController?.abort();
      askController?.abort();
      // Drain every in-flight write (triage apply/undo, learnings edit/
      // remove/promote, rerun) before onQuit/resolve: the caller may close
      // the state DB immediately after onQuit, so no write may still be
      // pending, and a committed receipt still reaches the screen first.
      const pending = [...pendingMutations, ...pendingAsks];
      const drain = pending.length > 0 ? Promise.allSettled(pending) : Promise.resolve();
      drain.then(() => {
        options.callbacks.onQuit?.();
        resolve();
      });
    };

    function onKey(key: KeyEvent): void {
      // A suspended editor owns the terminal exclusively: no key is ours to
      // handle (real terminals route them to the editor's own process; here
      // this is the belt-and-braces guard alongside the paused stdin).
      if (editorSuspended) return;
      // Quitting: once finishOnce has started draining in-flight writes, no
      // further key starts a new action or re-enters any modal.
      if (finished) return;
      if (isCtrlC(key)) {
        abortAsk();
        finishOnce();
        return;
      }
      if (helpOpen) {
        if (isQuit(key) || isEscape(key) || isHelp(key)) {
          helpOpen = false;
          render();
          return;
        }
        if (isChar(key, "t") && !isTextInputActive()) {
          helpOpen = false;
          openThemePicker();
          return;
        }
        return;
      }
      if (themePicker) {
        if (themePicker.saving) {
          // Writing: never dismissible via Escape, but q still quits —
          // finishOnce drains this persist before the app actually exits.
          if (isQuit(key)) finishOnce();
          return;
        }
        // Not writing: q dismisses the picker like every other non-writing
        // overlay (help), restoring the exact pre-picker theme -- it does not
        // fall through to a full app quit while this modal owns the keyboard.
        if (isQuit(key)) {
          restoreThemeAndClosePicker();
          render();
          return;
        }
        const action = handleThemePickerKey(themePicker, key);
        if (action.type === "cancel") {
          restoreThemeAndClosePicker();
          render();
          return;
        }
        if (action.type === "move") {
          themePicker = { ...themePicker, selectedIndex: action.index };
          previewTheme(themePicker.selectedIndex);
          render();
          return;
        }
        if (action.type === "apply") {
          applyThemeChoice();
          return;
        }
        return;
      }
      if (isChar(key, "t") && !isTextInputActive()) {
        openThemePicker();
        return;
      }
      if (screen === "learnings") {
        if (learningsStage.kind === "edit-input") {
          const stage = learningsStage;
          const currentText = stage.field === "pattern" ? stage.pattern : stage.statement;
          const action = handleEditInputKey(stage.field, currentText, key);
          if (action.type === "cancel") {
            learningsStage = { kind: "idle" }; // esc/tab-from-cancel: no write
            learningEditTarget = undefined;
            render();
            return;
          }
          if (action.type === "toggle-field") {
            learningsStage = { ...stage, field: nextEditField(stage.field) };
            render();
            return;
          }
          if (action.type === "cycle-scope") {
            const scope = nextLearningScope(stage.scope);
            // Scope and pattern travel together: repo always shows "**"
            // (visibly, never silently), leaving repo clears a stale "**" so
            // the user must supply a concrete pattern before submitting.
            learningsStage = { ...stage, scope, pattern: defaultPatternForScope(scope, stage.pattern) };
            render();
            return;
          }
          if (action.type === "type") {
            if (stage.field === "pattern" && stage.scope === "repo") return; // fixed for repo scope
            learningsStage =
              stage.field === "pattern"
                ? { ...stage, pattern: action.input }
                : { ...stage, statement: action.input };
            render();
            return;
          }
          if (action.type === "submit" && learningEditTarget) {
            submitLearningEdit(stage.statement, stage.scope, stage.pattern);
            return;
          }
          return;
        }
        if (learningsStage.kind === "remove-confirm") {
          const action = handleRemoveConfirmKey(key);
          const selectedItem = learningsList[clampIndex(learningsSelected, learningsList.length)];
          if (action.type === "confirm" && selectedItem) {
            submitLearningRemove(selectedItem);
            return;
          }
          if (action.type === "cancel") {
            learningsStage = { kind: "idle" };
            render();
          }
          return;
        }
        if (learningsStage.kind === "promotion-preview") {
          const action = handlePromotionPreviewKey(key);
          const selectedItem = learningsList[clampIndex(learningsSelected, learningsList.length)];
          if (action.type === "confirm" && selectedItem) {
            submitPromotionApply(selectedItem);
            return;
          }
          if (action.type === "cancel") {
            learningsStage = { kind: "idle" };
            render();
          }
          return;
        }
        if (learningsStage.kind === "conflicts-result") {
          if (isQuit(key) || isEscape(key) || isEnter(key)) {
            learningsStage = { kind: "idle" };
            render();
          }
          return;
        }
        if (learningsStage.kind !== "idle") {
          if (isLearningsPersisting(learningsStage)) {
            // Writing: never dismissible, never overlapped. q still quits —
            // finishOnce drains this write before the app actually exits.
            if (isQuit(key)) finishOnce();
            return;
          }
          // Preparation only (loading/promotion-loading/conflicts-loading):
          // safe to cancel, nothing written yet.
          if (isQuit(key) || isEscape(key)) {
            learningsOpId += 1;
            learningsStage = { kind: "idle" };
            render();
          }
          return;
        }
        const count = learningsList.length;
        const action = handleLearningsListKey(count, learningsSelected, key);
        if (!learningsReady && action.type !== "back" && action.type !== "help") return;
        if (action.type === "move") learningsSelected = action.index;
        else if (action.type === "help") helpOpen = true;
        else if (action.type === "back") {
          screen = learningsCameFrom;
          render();
          return;
        } else if (action.type === "edit") {
          const item = learningsList[clampIndex(learningsSelected, count)];
          if (item && learningsRepo) {
            learningEditTarget = {
              item: structuredClone(item),
              repo: learningsRepo,
              ...(learningsRunId ? { runId: learningsRunId } : {}),
            };
            learningsStage = {
              kind: "edit-input",
              field: "statement",
              statement: item.learning.statement,
              scope: item.learning.scope,
              pattern: item.learning.pattern,
            };
          }
        } else if (action.type === "remove") {
          if (learningsList[clampIndex(learningsSelected, count)])
            learningsStage = { kind: "remove-confirm" };
        } else if (action.type === "preview-promotion") {
          const item = learningsList[clampIndex(learningsSelected, count)];
          if (item) {
            startPromotionPreview(item);
            return;
          }
        } else if (action.type === "conflicts") {
          const item = learningsList[clampIndex(learningsSelected, count)];
          if (item) {
            startConflictsCheck(item);
            return;
          }
        } else {
          return;
        }
        render();
        return;
      }
      if (screen === "findings" && filterInput !== null) {
        const result = applyFilterKeystroke(filterInput, key);
        filterInput = result.input;
        if (result.done) {
          if (!result.cancelled) {
            findingsFilter = parseFilter(result.input);
            findingsSelected = 0;
            findingsListScroll = 0;
            resetTriageForSelection();
          }
          filterInput = null;
        }
        render();
        return;
      }
      if (screen === "dashboard") {
        if (isChar(key, "l")) {
          openLearnings("dashboard");
          return;
        }
        const action = handleDashboardKey(dashboardModel, dashboardSelected, key);
        if (action.type === "move") dashboardSelected = action.index;
        else if (action.type === "open") openRun(action.runId);
        else if (action.type === "help") helpOpen = true;
        else if (action.type === "quit") {
          finishOnce();
          return;
        } else return;
        render();
        return;
      }
      if (screen === "progress") {
        if (isEnter(key) && findingsSource().length > 0) {
          screen = "findings";
          findingsFocus = "list";
          findingsListScroll = 0;
          findingsDetailScroll = 0;
          resetTriageForSelection();
          render();
          return;
        }
        const action = handleProgressKey(key);
        if (action.type === "help") helpOpen = true;
        else if (action.type === "quit") {
          if (cameFromDashboard) {
            unsubscribeRun?.();
            unsubscribeRun = undefined;
            currentRun = undefined;
            runError = undefined;
            screen = "dashboard";
          } else {
            finishOnce();
            return;
          }
        } else return;
        render();
        return;
      }
      // findings
      const findingsTailList = visibleFindings(findingsSource(), findingsFilter);
      const findingsTailSelected = findingsTailList[clampIndex(findingsSelected, findingsTailList.length)];

      if (askStage.kind === "question") {
        const result = applyAskInputKeystroke(askStage.input, key);
        if (result.done) {
          if (result.cancelled) {
            abortAsk();
            render();
          } else if (findingsTailSelected) {
            submitAsk(findingsTailSelected, result.input);
          }
        } else {
          askStage = { kind: "question", input: result.input };
          render();
        }
        return;
      }
      if (askStage.kind === "pending") {
        if (isEscape(key)) {
          abortAsk();
          render();
        } else if (isQuit(key)) {
          abortAsk();
          screen = "progress";
          render();
        }
        return;
      }
      if (askStage.kind === "result") {
        if (isEscape(key)) {
          askStage = { kind: "idle" };
          render();
        } else if (isDown(key)) {
          askStage = { ...askStage, scroll: askStage.scroll + 1 };
          render();
        } else if (isUp(key)) {
          askStage = { ...askStage, scroll: Math.max(0, askStage.scroll - 1) };
          render();
        } else if (isQuit(key)) {
          askStage = { kind: "idle" };
          screen = "progress";
          render();
        }
        return;
      }

      // Triage text-input modals take priority over anything else here.
      if (triageStage.kind === "reason-input") {
        const result = applyFilterKeystroke(triageStage.input, key);
        if (result.done) {
          if (result.cancelled || result.input.trim() === "" || !findingsTailSelected) {
            triageStage = { kind: "idle" };
            render();
          } else {
            submitReasonInput(findingsTailSelected, result.input.trim());
          }
        } else {
          triageStage = { kind: "reason-input", input: result.input };
          render();
        }
        return;
      }
      if (triageStage.kind === "proposal-review" && triageStage.editingField) {
        const stage = triageStage;
        const action = handleProposalEditKey(stage.editInput, key);
        if (action.type === "cancel") {
          const { editingField: _editing, ...rest } = stage;
          triageStage = rest;
          render();
          return;
        }
        if (action.type === "type") {
          triageStage = { ...stage, editInput: action.input };
          render();
          return;
        }
        if (action.type === "submit") {
          const field = stage.editingField;
          const value = stage.editInput.trim();
          const { editingField: _editing, ...rest } = stage;
          triageStage = {
            ...rest,
            proposal: {
              ...stage.proposal,
              candidate:
                field === "pattern"
                  ? { ...stage.proposal.candidate, pattern: value || undefined }
                  : { ...stage.proposal.candidate, statement: value || stage.proposal.candidate.statement },
            },
          };
          render();
          return;
        }
        return;
      }
      if (triageStage.kind === "proposal-review") {
        const action = handleProposalReviewKey(key);
        const stage = triageStage;
        if (action.type === "confirm" && findingsTailSelected) {
          confirmProposal(findingsTailSelected, stage);
          return;
        }
        if (action.type === "cycle-kind") {
          triageStage = {
            ...stage,
            proposal: {
              ...stage.proposal,
              candidate: {
                ...stage.proposal.candidate,
                kind: nextProposalKind(stage.proposal.candidate.kind),
              },
            },
          };
        } else if (action.type === "cycle-scope") {
          triageStage = {
            ...stage,
            proposal: {
              ...stage.proposal,
              candidate: {
                ...stage.proposal.candidate,
                scope: nextProposalScope(stage.proposal.candidate.scope),
              },
            },
          };
        } else if (action.type === "edit-pattern") {
          triageStage = {
            ...stage,
            editingField: "pattern",
            editInput: stage.proposal.candidate.pattern ?? "",
          };
        } else if (action.type === "edit-statement") {
          triageStage = {
            ...stage,
            editingField: "statement",
            editInput: stage.proposal.candidate.statement,
          };
        } else if (action.type === "cancel") {
          triageStage = { kind: "idle" };
        } else {
          return;
        }
        render();
        return;
      }
      if (triageStage.kind !== "idle") {
        if (isTriagePersisting(triageStage)) {
          // Writing: never dismissible, never overlapped. q still quits —
          // finishOnce drains this write before the app actually exits.
          if (isQuit(key)) finishOnce();
          return;
        }
        // Preparation only (loading/proposing): safe to cancel, nothing
        // written yet.
        if (isQuit(key) || isEscape(key)) {
          triageOpId += 1; // invalidate any in-flight load/propose so its resolution is ignored
          triageStage = { kind: "idle" };
          render();
        }
        return;
      }

      if (isTab(key)) {
        findingsFocus = findingsFocus === "list" ? "detail" : findingsFocus === "detail" ? "excerpt" : "list";
        render();
        return;
      }

      if (findingsTailSelected) {
        if (isCharShift(key, "a")) {
          startAsk();
          return;
        }
        if (isCharShift(key, "f")) {
          copyFixPromptAllVerified();
          return;
        }
        if (isCharShift(key, "r")) {
          rerunSelected(findingsTailSelected);
          return;
        }
        const triageAction = handleTriageIdleKey(key);
        if (triageAction.type !== "none") {
          startTriage(triageAction.type, findingsTailSelected);
          return;
        }
        if (isChar(key, "f")) {
          copyFixPromptSelected(findingsTailSelected);
          return;
        }
        if (isChar(key, "o")) {
          openInEditor(findingsTailSelected);
          return;
        }
        if (isChar(key, "e")) {
          detailMode = detailMode === "full" ? "compact" : "full";
          render();
          return;
        }
      }
      if (isChar(key, "l")) {
        openLearnings("findings");
        return;
      }
      if (findingsFocus !== "list") {
        if (isDown(key)) {
          if (findingsFocus === "detail") findingsDetailScroll += 1;
          else findingsExcerptScroll += 1;
        } else if (isUp(key)) {
          if (findingsFocus === "detail") findingsDetailScroll -= 1;
          else findingsExcerptScroll -= 1;
        } else if (isFilter(key)) filterInput = "";
        else if (isHelp(key)) helpOpen = true;
        else if (isQuit(key)) screen = "progress";
        else return;
        render();
        return;
      }
      const listAction = handleFindingsListKey(findingsTailList.length, findingsSelected, key);
      if (listAction.type === "move") {
        findingsSelected = listAction.index;
        resetTriageForSelection();
        actionMessage = undefined;
      } else if (listAction.type === "filter") {
        filterInput = "";
      } else if (listAction.type === "help") {
        helpOpen = true;
      } else if (listAction.type === "quit") {
        screen = "progress";
      } else return;
      render();
    }

    renderer.keyInput.on("keypress", onKey);
    renderer.on("resize", render);
    // Covers destroy paths we do not initiate ourselves (e.g. SIGINT/SIGTERM
    // via CliRenderer's exitSignals): unsubscribe/onQuit still run exactly once.
    renderer.once(CliRenderEvents.DESTROY, finishOnce);

    if (options.callbacks.onSubscribeDashboard) {
      unsubscribeDashboard = options.callbacks.onSubscribeDashboard(
        (model) => {
          if (finished) return;
          dashboardModel = model;
          dashboardRefreshError = undefined;
          render();
        },
        (error) => {
          if (finished) return;
          dashboardRefreshError = boundedError(error);
          render();
        },
      );
    }

    if (currentRun) {
      generation += 1;
      const gen = generation;
      if (!currentRun.state.terminal) subscribeToRun(currentRun.runId, gen);
    }
    render();
  });
  return { promise, finishOnce };
}

/** Exposed for tests that want totals without a renderer. */
export { computeTotals };
