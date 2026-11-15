// Findings screen: sortable/filterable list with a detail pane.
import type { KeyEvent } from "@opentui/core";
import type { Finding, FindingSource, Severity, Verdict } from "../types.ts";
import { isDown, isEnter, isEscape, isFilter, isHelp, isQuit, isUp } from "./keys.ts";
import { filetypeForPath } from "./syntax.ts";
import type { ThemeToken } from "./theme.ts";
import type { Line } from "./view.ts";
export interface FindingsFilter {
  severity?: Severity;
  source?: FindingSource;
  verdict?: Verdict;
  fileSubstring?: string;
}

export interface FindingDetailExtra {
  ruleText?: string;
  verifierReason?: string;
  excerpt?: { text: string; startLine: number };
  /** Excerpt-specific failure; ruleText/verifierReason above still render. */
  error?: string;
  loading?: boolean;
}

const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };

export function sortFindings(findings: readonly Finding[]): Finding[] {
  return [...findings].sort((a, b) => {
    const sev = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (sev !== 0) return sev;
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    return a.line - b.line;
  });
}

export function parseFilter(raw: string): FindingsFilter {
  const filter: FindingsFilter = {};
  const fileParts: string[] = [];
  for (const token of raw.trim().split(/\s+/).filter(Boolean)) {
    const [key, ...rest] = token.split(":");
    const value = rest.join(":");
    if (key === "severity" && value) filter.severity = value as Severity;
    else if (key === "source" && value) filter.source = value as FindingSource;
    else if (key === "verdict" && value) filter.verdict = value as Verdict;
    else if (key === "file" && value) fileParts.push(value);
    else fileParts.push(token);
  }
  if (fileParts.length > 0) filter.fileSubstring = fileParts.join(" ");
  return filter;
}

export function matchesFilter(finding: Finding, filter: FindingsFilter): boolean {
  if (filter.severity && finding.severity !== filter.severity) return false;
  if (filter.source && finding.source !== filter.source) return false;
  if (filter.verdict && finding.verdict !== filter.verdict) return false;
  if (filter.fileSubstring && !finding.file.toLowerCase().includes(filter.fileSubstring.toLowerCase()))
    return false;
  return true;
}

export function visibleFindings(findings: readonly Finding[], filter: FindingsFilter): Finding[] {
  return sortFindings(findings.filter((f) => matchesFilter(f, filter)));
}

export type FindingsAction =
  | { type: "move"; index: number }
  | { type: "filter" }
  | { type: "help" }
  | { type: "quit" }
  | { type: "none" };

export function clampIndex(index: number, count: number): number {
  if (count <= 0) return 0;
  return Math.min(Math.max(index, 0), count - 1);
}

export function handleFindingsListKey(count: number, selectedIndex: number, key: KeyEvent): FindingsAction {
  if (isQuit(key)) return { type: "quit" };
  if (isHelp(key)) return { type: "help" };
  if (isFilter(key)) return { type: "filter" };
  if (isDown(key)) return { type: "move", index: clampIndex(selectedIndex + 1, count) };
  if (isUp(key)) return { type: "move", index: clampIndex(selectedIndex - 1, count) };
  return { type: "none" };
}

export interface FilterEditResult {
  input: string;
  done: boolean;
  cancelled: boolean;
}

export function applyFilterKeystroke(input: string, key: KeyEvent): FilterEditResult {
  if (isEscape(key)) return { input, done: true, cancelled: true };
  if (isEnter(key)) return { input, done: true, cancelled: false };
  if (key.name === "backspace") return { input: input.slice(0, -1), done: false, cancelled: false };
  if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta)
    return { input: input + key.sequence, done: false, cancelled: false };
  return { input, done: false, cancelled: false };
}

const SEVERITY_COLOR: Record<Severity, ThemeToken> = {
  critical: "critical",
  high: "high",
  medium: "medium",
  low: "low",
};
const SEVERITY_CHIP: Record<Severity, string> = {
  critical: "[C]",
  high: "[H]",
  medium: "[M]",
  low: "[L]",
};

function pad(s: string, n: number): string {
  return s.length >= n ? s.slice(0, n) : s + " ".repeat(n - s.length);
}

export function findingRowLine(finding: Finding, selected: boolean, wide: boolean, width: number): Line {
  const marker = selected ? "▸ " : "  ";
  const chip = SEVERITY_CHIP[finding.severity];
  const loc = `${finding.file}:${finding.line}`;
  const text = wide
    ? `${marker}${chip} ${pad(finding.severity, 9)}  ${pad(loc, 32)}  ${pad(finding.source, 11)}  ${pad(finding.verdict, 6)}  ${finding.title}`
    : `${marker}${chip} ${pad(finding.severity, 9)}${finding.title}`;
  // A single list row never wraps: truncate instead so long titles cannot
  // overflow past the terminal edge or into the next row.
  let bounded = "";
  for (const character of text) {
    if (Bun.stringWidth(bounded + character) > width) break;
    bounded += character;
  }
  if (bounded !== text && width > 0) {
    while (Bun.stringWidth(`${bounded}…`) > width) bounded = Array.from(bounded).slice(0, -1).join("");
    bounded += "…";
  }
  // Meaning never depends on color alone: the [C]/[H]/[M]/[L] chip above
  // carries severity as text, and critical/high stay bold even when the
  // selection highlight overrides fg to selection_fg.
  const bold = finding.severity === "critical" || finding.severity === "high";
  return selected
    ? { text: bounded, fg: "selection_fg", bg: "selection_bg", bold }
    : { text: bounded, fg: SEVERITY_COLOR[finding.severity], bold };
}

/** Title and active filter — always shown, never part of the scrollable window. */
export function findingsHeaderLines(filter: FindingsFilter, filterInput: string | null): Line[] {
  const lines: Line[] = [];
  lines.push({ text: "revu — findings", fg: "heading", bold: true });
  if (filterInput !== null) lines.push({ text: `/${filterInput}`, fg: "accent" });
  else {
    const parts: string[] = [];
    if (filter.severity) parts.push(`severity:${filter.severity}`);
    if (filter.source) parts.push(`source:${filter.source}`);
    if (filter.verdict) parts.push(`verdict:${filter.verdict}`);
    if (filter.fileSubstring) parts.push(`file:${filter.fileSubstring}`);
    lines.push({
      text: parts.length > 0 ? `filter: ${parts.join(" ")}` : "filter: (none) — press / to filter",
      fg: "muted",
    });
  }
  return lines;
}

/** One row per finding — the scrollable part of the list, windowed by the caller. */
export function findingsRowLines(findings: readonly Finding[], selectedIndex: number, width: number): Line[] {
  if (findings.length === 0) return [{ text: "No findings match." }];
  const wide = width >= 90;
  const selected = clampIndex(selectedIndex, findings.length);
  return findings.map((f, i) => findingRowLine(f, i === selected, wide, width));
}

function diffLines(finding: Finding): Line[] {
  if (!finding.suggestion) return [];
  const lines: Line[] = [{ text: "Suggestion", bold: true }];
  if (finding.suggestion)
    for (const l of finding.suggestion.split("\n")) lines.push({ text: `+ ${l}`, fg: "diff_add" });
  return lines;
}

export type DetailMode = "full" | "compact";

export function detailLines(
  finding: Finding,
  extra: FindingDetailExtra | undefined,
  width: number,
  mode: DetailMode = "full",
  includeExcerpt = true,
): Line[] {
  const lines: Line[] = [];
  lines.push({ text: finding.title, bold: true });
  lines.push({
    text: `${finding.severity} · ${finding.source} · ${finding.kind} · verdict:${finding.verdict}`,
    fg: SEVERITY_COLOR[finding.severity],
  });
  lines.push({ text: `${finding.file}:${finding.line}${finding.end_line ? `-${finding.end_line}` : ""}` });
  if (finding.rule_id) lines.push({ text: `rule: ${finding.rule_id}` });
  if (extra?.ruleText) lines.push({ text: `  ${extra.ruleText}`, fg: "muted" });
  lines.push({ text: "" });
  for (const l of finding.body.split("\n")) lines.push({ text: l });
  if (mode === "compact") return lines;
  const diff = diffLines(finding);
  if (diff.length > 0) {
    lines.push({ text: "" });
    lines.push(...diff);
  }
  if (extra?.verifierReason) {
    lines.push({ text: "" });
    lines.push({ text: `Verifier: ${extra.verifierReason}`, fg: "info" });
  }
  if (finding.seen_in) {
    lines.push({ text: "" });
    lines.push({
      text: `Seen in ${finding.seen_in.count}/${finding.seen_in.total} review passes`,
      fg: "muted",
    });
  }
  if (!includeExcerpt) return lines;
  lines.push({ text: "" });
  if (extra?.loading) lines.push({ text: "Loading excerpt…", fg: "muted" });
  else if (extra?.error) lines.push({ text: `Excerpt error: ${extra.error}`, fg: "error", bold: true });
  else if (extra?.excerpt) {
    lines.push({ text: "Excerpt", bold: true });
    const start = extra.excerpt.startLine;
    const filetype = filetypeForPath(finding.file);
    if (filetype) {
      lines.push({
        text: extra.excerpt.text,
        code: {
          source: extra.excerpt.text,
          filetype,
          startLine: start,
          reportedRange: { start: finding.line, end: finding.end_line ?? finding.line },
        },
      });
    } else {
      extra.excerpt.text.split(/\r\n|\r|\n/).forEach((text, i) => {
        const targeted = start + i >= finding.line && start + i <= (finding.end_line ?? finding.line);
        lines.push({
          text: `${String(start + i).padEnd(5, " ")}${targeted ? "▸" : " "}${text}`,
          fg: targeted ? "accent" : "muted",
          bold: targeted,
        });
      });
    }
  }
  return lines;
}
