// Theme picker: pure state shape, key mapping, and line rendering for the
// `t` overlay. app.ts owns the async preview()/persist() calls through the
// frozen ThemePicker port, staleness guards, and restoring the pre-picker
// theme on Esc/failure — this module only describes what the picker looks
// like and how keys map to intents, matching triage.ts/learnings.ts.
import type { KeyEvent } from "@opentui/core";
import { isDown, isEnter, isEscape, isUp } from "./keys.ts";
import type { Theme } from "./theme.ts";
import type { Line } from "./view.ts";

export interface ThemePickerOpen {
  names: readonly string[];
  selectedIndex: number;
  previewing: boolean;
  saving: boolean;
  error?: string;
}

export type ThemePickerAction =
  | { type: "move"; index: number }
  | { type: "apply" }
  | { type: "cancel" }
  | { type: "none" };

/** Pure key mapping. While saving, every key is swallowed — Enter must
 * never fire a second persist and arrows/Esc must never race it. */
export function handleThemePickerKey(stage: ThemePickerOpen, key: KeyEvent): ThemePickerAction {
  if (stage.saving) return { type: "none" };
  if (isEscape(key)) return { type: "cancel" };
  if (isEnter(key)) return { type: "apply" };
  if (isDown(key)) return { type: "move", index: Math.min(stage.names.length - 1, stage.selectedIndex + 1) };
  if (isUp(key)) return { type: "move", index: Math.max(0, stage.selectedIndex - 1) };
  return { type: "none" };
}

/** Title row — always shown, never part of the scrollable name window. */
export function themePickerTitleLine(): Line {
  return { text: "Theme", fg: "heading", bold: true };
}

/** One row per theme name — the scrollable part of the picker, windowed by
 * the caller with the same keepVisible/windowOf helpers every other bounded
 * list (dashboard, findings, learnings) already uses. `activeTheme` is
 * whatever is currently rendered (the live preview, or the pre-picker theme
 * before any move) — used only to mark which entry is actually on screen,
 * independent of cursor position. */
export function themePickerRowLines(stage: ThemePickerOpen, activeTheme: Theme): Line[] {
  return stage.names.map((name, i) => {
    const selected = i === stage.selectedIndex;
    const marker = selected ? "▸ " : "  ";
    const current = name === activeTheme.name ? " (active)" : "";
    const text = `${marker}${name}${current}`;
    return selected ? { text, fg: "selection_fg", bg: "selection_bg" } : { text };
  });
}

const MAX_DIAGNOSTIC_LINES = 3;

/** Bounded, deduped summary of the active theme's own diagnostics (contrast
 * adjustments, unverifiable capability checks) — never one line per entry
 * when there are many, and never re-computed as a side effect: this is a
 * pure function of the theme already resolved, called from the normal
 * render pass, not a per-frame log call. */
export function themePickerDiagnosticsLines(activeTheme: Theme): Line[] {
  const diagnostics = activeTheme.diagnostics;
  if (diagnostics.length === 0) return [];
  const shown = diagnostics.slice(0, MAX_DIAGNOSTIC_LINES);
  const lines: Line[] = shown.map((d) => ({ text: `${d.kind}: ${d.message}`, fg: "muted" }));
  const remaining = diagnostics.length - shown.length;
  if (remaining > 0) {
    const counts = { warning: 0, adjusted: 0, unverifiable: 0 };
    for (const d of diagnostics) counts[d.kind] += 1;
    lines.push({
      text: `…and ${remaining} more (${counts.adjusted} adjusted, ${counts.unverifiable} unverifiable, ${counts.warning} warning)`,
      fg: "muted",
    });
  }
  return lines;
}

/** Status rows — always shown below the name window, never scrolled away:
 * diagnostics first, then the live saving/previewing state, then any error
 * last so it stays the most visually recent line and is never pushed off
 * by a long name list (the caller reserves these rows before windowing). */
export function themePickerStatusLines(stage: ThemePickerOpen, activeTheme: Theme): Line[] {
  const lines: Line[] = [...themePickerDiagnosticsLines(activeTheme)];
  if (stage.saving) lines.push({ text: "Saving…", fg: "muted" });
  else if (stage.previewing) lines.push({ text: "Previewing…", fg: "muted" });
  if (stage.error) lines.push({ text: stage.error, fg: "error", bold: true });
  return lines;
}

export function themePickerHint(stage: ThemePickerOpen): string {
  return stage.saving ? "saving… please wait" : "j/k move  enter apply  esc cancel";
}
