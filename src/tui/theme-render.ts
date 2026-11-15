// Converts a resolved Theme into native OpenTUI RGBA instances, computed
// once per theme activation — never per frame, never a mutable global. Uses
// the installed @opentui/core RGBA factories directly (verified against the
// real class: RGBA.fromHex, RGBA.fromIndex, RGBA.defaultForeground/
// defaultBackground) instead of a duplicate hand-rolled palette, so the
// resulting RGBA's own `.intent` ("rgb" | "indexed" | "default") faithfully
// carries what theme.ts already decided — this module makes no further
// capability/quantization decisions of its own.
import { RGBA } from "@opentui/core";
import type { Theme, ThemeColor, ThemeToken } from "./theme.ts";

export type ThemePalette = Readonly<Record<ThemeToken, RGBA>>;

/** `bg`/`selection_bg`/`finding_bg` paint background surfaces; every other token is
 * read as a foreground color (text, border line, or a selected row's own
 * fg override). Used only to pick `defaultForeground` vs `defaultBackground`
 * for a "default"-kind color — never changes an explicit rgb/ansi value. */
const BACKGROUND_TOKENS: ReadonlySet<ThemeToken> = new Set(["bg", "selection_bg", "finding_bg"]);

function toHex(r: number, g: number, b: number): string {
  const c = (n: number) => Math.round(n).toString(16).padStart(2, "0");
  return `#${c(r)}${c(g)}${c(b)}`;
}

function resolveColor(color: ThemeColor, token: ThemeToken): RGBA {
  if (color.kind === "rgb") return RGBA.fromHex(toHex(color.r, color.g, color.b));
  if (color.kind === "ansi") return RGBA.fromIndex(color.index);
  return BACKGROUND_TOKENS.has(token) ? RGBA.defaultBackground() : RGBA.defaultForeground();
}

/** Convert every token once, at theme activation. The caller (app.ts) caches
 * the result in session state and recomputes only when the active theme
 * changes (initial load, picker preview, picker apply/cancel/failure) —
 * never per frame, never a mutable module-level global. Every token always
 * resolves to a real RGBA (never omitted): a "default"-kind token still
 * carries `.intent === "default"`, which is what lets the native renderer
 * treat it as "the terminal's own color", not a hardcoded literal. */
export function resolveThemePalette(theme: Theme): ThemePalette {
  const palette = {} as Record<ThemeToken, RGBA>;
  for (const token of Object.keys(theme.colors) as ThemeToken[]) {
    palette[token] = resolveColor(theme.colors[token], token);
  }
  return palette;
}
