// Shared, pure view primitives: the rendered-row type and viewport math.
// Dependency-free of @opentui/core and other screen modules (theme.ts is the
// one frozen exception: it defines ThemeToken, not a screen).
import type { ThemeToken } from "./theme.ts";

/** One rendered row. Kept minimal: a whole line shares one color, which is
 * enough for a review dashboard and keeps rendering trivial to test. */
export interface Line {
  text: string;
  fg?: ThemeToken;
  bg?: ThemeToken;
  bold?: boolean;
  dim?: boolean;
  code?: {
    source: string;
    filetype: string;
    startLine: number;
    reportedRange?: { start: number; end: number };
  };
}

/** Adjust a scroll offset so `selected` stays within the visible window. */
export function keepVisible(
  offset: number,
  selected: number,
  itemCount: number,
  visibleRows: number,
): number {
  if (visibleRows <= 0 || itemCount <= 0) return 0;
  let next = offset;
  if (selected < next) next = selected;
  if (selected >= next + visibleRows) next = selected - visibleRows + 1;
  return clampScroll(next, itemCount, visibleRows);
}

/** Clamp a scroll offset to the valid range for a list of this length. */
export function clampScroll(offset: number, itemCount: number, visibleRows: number): number {
  if (visibleRows <= 0 || itemCount <= 0) return 0;
  const maxOffset = Math.max(0, itemCount - visibleRows);
  return Math.min(Math.max(offset, 0), maxOffset);
}

/** The visible slice of `items` for a given scroll offset and window size. */
export function windowOf<T>(items: readonly T[], offset: number, visibleRows: number): T[] {
  if (visibleRows <= 0) return [];
  return items.slice(offset, offset + visibleRows);
}

/**
 * Word-wrap one rendered row to at most `maxWidth` display columns. Embedded
 * hard line breaks (\n, \r\n, or lone \r) split into separate rows first —
 * OpenTUI renders each as its own terminal line regardless of how many Line
 * objects it came from, so a Line with baked-in newlines (e.g. matched rule
 * text spanning several source lines) must become that many rows before
 * width-wrapping, or windowing/scrolling misses the extra rows entirely.
 * Blank lines from adjacent or trailing breaks are preserved. Long words
 * within a segment still hard-break at the width. Style (fg/bg/bold) carries
 * to every resulting row.
 */
export function wrapLine(
  line: Line,
  maxWidth: number,
  measure: (text: string) => number = Bun.stringWidth,
): Line[] {
  const segments = line.text.split(/\r\n|\r|\n/);
  return segments.flatMap((text) => wrapSegment(line, text, maxWidth, measure));
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
function wrapSegment(line: Line, text: string, maxWidth: number, measure: (text: string) => number): Line[] {
  const width = Math.max(1, Math.floor(maxWidth));
  if (measure(text) <= width) return [{ ...line, text }];
  const rows: string[] = [];
  let current = "";
  for (const word of text.split(" ")) {
    const candidate = current === "" ? word : `${current} ${word}`;
    if (measure(candidate) > width && current !== "") {
      rows.push(current);
      current = "";
    } else if (current !== "") {
      current += " ";
    }
    for (const { segment } of graphemes.segment(word)) {
      // An indivisible cluster wider than the viewport cannot fit: omit it.
      if (measure(segment) > width) continue;
      if (measure(current + segment) > width) {
        rows.push(current);
        current = "";
      }
      current += segment;
    }
  }
  if (current !== "" || rows.length === 0) rows.push(current);
  return rows.map((text) => ({ ...line, text }));
}

/** Word-wrap every line in `lines`, flattening the result. */
export function wrapLines(
  lines: readonly Line[],
  maxWidth: number,
  measure: (text: string) => number = Bun.stringWidth,
): Line[] {
  return lines.flatMap((line) => wrapLine(line, maxWidth, measure));
}
