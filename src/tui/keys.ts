// Key matching helpers. Pure, no renderer dependency — testable in isolation.
import type { KeyEvent } from "@opentui/core";

export function isChar(key: KeyEvent, ch: string): boolean {
  return key.name === ch && !key.ctrl && !key.meta;
}

export function isAny(key: KeyEvent, names: readonly string[]): boolean {
  return names.includes(key.name) && !key.ctrl && !key.meta;
}

export const UP_KEYS = ["k", "up"] as const;
export const DOWN_KEYS = ["j", "down"] as const;

export const isUp = (key: KeyEvent): boolean => isAny(key, UP_KEYS);
export const isDown = (key: KeyEvent): boolean => isAny(key, DOWN_KEYS);
export const isEnter = (key: KeyEvent): boolean => key.name === "return" && !key.ctrl;
export const isEscape = (key: KeyEvent): boolean => key.name === "escape";
export const isQuit = (key: KeyEvent): boolean => isChar(key, "q");
export const isHelp = (key: KeyEvent): boolean => isChar(key, "?") || (key.name === "/" && key.shift);
export const isFilter = (key: KeyEvent): boolean => key.name === "/" && !key.shift;
/** Ctrl-C: handled the same as `q`, through the app quit path, so cleanup
 * (unsubscribe, onQuit, renderer.destroy) always runs. Never left to OpenTUI's
 * built-in exitOnCtrlC, which destroys the renderer directly and bypasses it. */
export const isCtrlC = (key: KeyEvent): boolean => key.ctrl && key.name === "c";
/** Switches keyboard focus between the findings list and the detail pane. */
export const isTab = (key: KeyEvent): boolean => key.name === "tab";
/** A shifted letter (e.g. Shift+f for "F"): most keypress parsers report
 * the base lowercase name plus a shift flag rather than the glyph itself. */
export const isCharShift = (key: KeyEvent, ch: string): boolean =>
  key.name === ch && key.shift && !key.ctrl && !key.meta;

/** Global footer hint line shown on every screen (narrow-safe: caller truncates). */
export const GLOBAL_HINTS = "j/k move  enter open  ?  help  t  theme  q  back/quit";
