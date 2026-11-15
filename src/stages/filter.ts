import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import picomatch from "picomatch";
import { findingFingerprint } from "../state/db.ts";
import type { Finding, Learning, RiskReport, Severity } from "../types.ts";

import {
  type PairVerdict,
  type PreparedEquivalence,
  groupEquivalentFindings,
} from "./finding-equivalence.ts";

const rank: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };
const MAX_SOURCE_BYTES = 1024 * 1024;

export interface FilteredFindings {
  findings: (Finding & { fingerprint?: string })[];
  inline: (Finding & { fingerprint: string })[];
  nitpicks: (Finding & { fingerprint?: string })[];
  outsideDiff: (Finding & { fingerprint?: string })[];
  inlineOverflow: (Finding & { fingerprint: string })[];
  /** @deprecated use outsideDiff and inlineOverflow. */
  overflow: (Finding & { fingerprint?: string })[];
  suppressed: SuppressedFinding[];
  suppressedByOutcome: OutcomeSuppressedFinding[];
  droppedLow: number;
  mergedDuplicates: number;
}
export interface SuppressedFinding {
  learning_id: string;
  finding_id: string;
}
export interface OutcomeSuppressedFinding {
  finding_id: string;
  fingerprint: string;
}

export interface FilterInput {
  repoKey: string;
  cwd: string;
  findings: Finding[];
  posted: Set<string>;
  // lean-ctx: (file,line)-only dedup for kind-less findings since kind isn't persisted on FeedbackState; add a kind column if this over/under-suppresses in practice
  openByLocation?: Map<string, string>;
  rejected?: Set<string>;
  maxInline?: number;
  inlineMinSeverity?: Severity;
  nitpicks?: boolean;
  /** @deprecated compatibility for direct callers during the transition. */
  maxComments?: number;
  /** @deprecated compatibility for direct callers during the transition. */
  minSeverity?: Severity;
  riskReport?: RiskReport;
  learnings?: Learning[];
  inDiff?: (finding: Finding & { fingerprint?: string }) => boolean;
}

export async function filterFindings(input: FilterInput): Promise<FilteredFindings> {
  return finalizePrepared(await prepareFindings(input));
}

/** Dormant evidence-mode preparation; production uses the legacy wrapper above. */
export async function prepareFindings(input: FilterInput) {
  const risk = riskMap(input.riskReport);
  const exceptions = exceptionMatchers(input.learnings);
  const includeNitpicks = input.nitpicks ?? true;
  const suppressed: SuppressedFinding[] = [];
  const suppressedByOutcome: OutcomeSuppressedFinding[] = [];
  const withFp: (Finding & { fingerprint: string })[] = [];
  const lineTexts = new Map<string, string>();
  const outsideDiff: (Finding & { fingerprint?: string })[] = [];
  const seenOutsideDiff = new Set<string>();
  const nitpicks: (Finding & { fingerprint?: string })[] = [];
  let droppedLow = 0;
  for (const finding of input.findings) {
    validateFinding(finding);
    const learning = matchingException(finding, exceptions);
    if (learning) {
      suppressed.push({ learning_id: learning.id, finding_id: finding.id });
      continue;
    }
    const lineText = await sourceLine(input.cwd, finding.file, finding.line);
    if (lineText === undefined) {
      // No source-derived fingerprint can be computed; use only known identities.
      const openFingerprint = input.openByLocation?.get(
        locationKey(finding.file, finding.line, finding.rule_id),
      );
      const fingerprint = finding.fingerprint;
      const suppressedFingerprint =
        openFingerprint ??
        (fingerprint && (input.rejected?.has(fingerprint) || input.posted.has(fingerprint))
          ? fingerprint
          : undefined);
      if (suppressedFingerprint !== undefined) {
        suppressedByOutcome.push({ finding_id: finding.id, fingerprint: suppressedFingerprint });
        continue;
      }
      const key = tupleKey(finding);
      if (!seenOutsideDiff.has(key)) {
        seenOutsideDiff.add(key);
        if (finding.rule_id?.startsWith("static:config-syntax:") || input.inDiff?.(finding) === false)
          outsideDiff.push(finding);
        else if (finding.verdict === "unsure" && finding.severity === "low") {
          if (includeNitpicks) nitpicks.push(finding);
          else droppedLow++;
        } else outsideDiff.push(finding);
      }
      continue;
    }
    const fingerprint = findingFingerprint({
      repo: input.repoKey,
      file: finding.file,
      ...(finding.rule_id ? { rule_id: finding.rule_id } : {}),
      kind: finding.kind,
      lineText,
    });
    if (input.rejected?.has(fingerprint)) {
      suppressedByOutcome.push({ finding_id: finding.id, fingerprint });
      continue;
    }
    if (
      (finding.rule_id &&
        input.openByLocation?.has(locationKey(finding.file, finding.line, finding.rule_id))) ||
      (!finding.rule_id && input.openByLocation?.has(locationKey(finding.file, finding.line)))
    ) {
      suppressedByOutcome.push({ finding_id: finding.id, fingerprint });
      continue;
    }
    withFp.push({ ...finding, fingerprint });
    lineTexts.set(fingerprint, lineText);
  }
  withFp.sort((a, b) => compareFinding(a, b, risk, input.riskReport));
  const deduped: (Finding & { fingerprint: string })[] = [];
  const seen = new Set<string>();
  for (const finding of withFp) {
    const key = [finding.fingerprint, attributionLane(finding)].join("\0");
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(finding);
  }
  return {
    input,
    candidates: deduped,
    lineTexts,
    outsideDiff,
    nitpicks,
    suppressed,
    suppressedByOutcome,
    droppedLow,
  };
}

export type PreparedFindings = Awaited<ReturnType<typeof prepareFindings>>;
type Group = {
  finding: Finding & { fingerprint: string };
  fingerprints: Set<string>;
  customAgentName?: string;
};

/** Explicit dormant evidence mode: no judgments means retain distinct fingerprints. */
export function finalizeFindings(
  prepared: PreparedFindings,
  pairs: PreparedEquivalence,
  judgments: ReadonlyMap<string, PairVerdict>,
): FilteredFindings {
  const threshold = prepared.input.inlineMinSeverity ?? prepared.input.minSeverity ?? "medium";
  const groups = groupEquivalentFindings(
    prepared.candidates,
    pairs,
    judgments,
    (f) =>
      !f.rule_id?.startsWith("static:config-syntax:") &&
      prepared.input.inDiff?.(f) !== false &&
      !(f.verdict === "unsure" && f.severity === "low") &&
      rank[f.severity] <= rank[threshold],
  );
  return finalizePrepared(prepared, groups);
}

function finalizePrepared(prepared: PreparedFindings, evidenceGroups?: Group[]): FilteredFindings {
  const { input, candidates: deduped, lineTexts } = prepared;
  const outsideDiff = [...prepared.outsideDiff];
  const nitpicks = [...prepared.nitpicks];
  const suppressed = [...prepared.suppressed];
  const suppressedByOutcome = [...prepared.suppressedByOutcome];
  let droppedLow = prepared.droppedLow;
  const risk = riskMap(input.riskReport);
  const inlineMinSeverity = input.inlineMinSeverity ?? input.minSeverity ?? "medium";
  const maxInline = input.maxInline ?? input.maxComments ?? 100;
  const includeNitpicks = input.nitpicks ?? true;
  // lean-ctx: exact (file,line,lineText) reviewer-source match across reviewers/samples treated as the same issue; a rare genuinely-distinct second reviewer finding on the identical line will be merged away, accepted given duplicate-posting is far more common and disruptive
  type Group = {
    finding: Finding & { fingerprint: string };
    fingerprints: Set<string>;
    customAgentName?: string;
  };
  const merged: Group[] = [];
  const byLocation = new Map<string, Group>();
  let mergedDuplicates = 0;
  for (const finding of evidenceGroups ? [] : deduped) {
    if (!isReviewerFinding(finding)) {
      merged.push({ finding, fingerprints: new Set([finding.fingerprint]) });
      continue;
    }
    const key = `${finding.file}\0${finding.line}\0${lineTexts.get(finding.fingerprint)}`;
    const existing = byLocation.get(key);
    if (!existing) {
      const group = {
        finding,
        fingerprints: new Set([finding.fingerprint]),
        ...(finding.custom_agent_name?.trim() ? { customAgentName: finding.custom_agent_name.trim() } : {}),
      };
      byLocation.set(key, group);
      merged.push(group);
    } else {
      const duplicateOrder = compareDuplicateFinding(finding, existing.finding);
      const winner =
        duplicateOrder < 0 ||
        (duplicateOrder === 0 && compareFinding(finding, existing.finding, risk, input.riskReport) < 0)
          ? finding
          : existing.finding;
      const seenIn = unionSeenIn(existing.finding.seen_in, finding.seen_in);
      const customAgentName =
        existing.customAgentName && finding.custom_agent_name?.trim() === existing.customAgentName
          ? existing.customAgentName
          : undefined;
      const { custom_agent_name: _customAgentName, ...base } = winner;
      const mergedFinding = {
        ...base,
        ...(customAgentName ? { custom_agent_name: customAgentName } : {}),
        ...(seenIn ? { seen_in: seenIn } : {}),
      };
      const group = {
        finding: mergedFinding,
        fingerprints: new Set([...existing.fingerprints, finding.fingerprint]),
        ...(customAgentName ? { customAgentName } : {}),
      };
      merged[merged.indexOf(existing)] = group;
      byLocation.set(key, group);
      mergedDuplicates++;
    }
  }
  const inlineEligible: (Finding & { fingerprint: string })[] = [];
  if (evidenceGroups) mergedDuplicates = deduped.length - evidenceGroups.length;
  for (const { finding, fingerprints } of evidenceGroups ?? merged) {
    const posted = [...fingerprints].sort().find((fingerprint) => input.posted.has(fingerprint));
    if (posted) {
      suppressedByOutcome.push({ finding_id: finding.id, fingerprint: posted });
      continue;
    }
    if (finding.rule_id?.startsWith("static:config-syntax:") || input.inDiff?.(finding) === false)
      outsideDiff.push(finding);
    else if (finding.verdict === "unsure" && finding.severity === "low") {
      if (includeNitpicks) nitpicks.push(finding);
      else droppedLow++;
    } else if (rank[finding.severity] <= rank[inlineMinSeverity]) inlineEligible.push(finding);
    else if (includeNitpicks) nitpicks.push(finding);
    else droppedLow++;
  }
  inlineEligible.sort((a, b) => compareFinding(a, b, risk, input.riskReport));
  const inline = inlineEligible.slice(0, maxInline);
  const inlineOverflow = inlineEligible.slice(maxInline);
  for (const bucket of [nitpicks, outsideDiff, inlineOverflow])
    bucket.sort((a, b) => compareFinding(a, b, risk, input.riskReport));
  const findings = [...inline, ...nitpicks, ...outsideDiff, ...inlineOverflow].sort((a, b) =>
    compareFinding(a, b, risk, input.riskReport),
  );
  return {
    findings,
    inline,
    nitpicks,
    outsideDiff,
    inlineOverflow,
    overflow: [...outsideDiff, ...inlineOverflow],
    suppressed,
    suppressedByOutcome,
    droppedLow,
    mergedDuplicates,
  };
}
export function compareFinding(
  a: Finding & { fingerprint?: string },
  b: Finding & { fingerprint?: string },
  risk: Map<string, "high" | "medium" | "low">,
  report?: RiskReport,
): number {
  return (
    compareSeverityAndConfidence(a, b) ||
    riskRank(risk.get(a.file) ?? defaultRisk(report)) - riskRank(risk.get(b.file) ?? defaultRisk(report)) ||
    a.file.localeCompare(b.file) ||
    a.line - b.line ||
    (a.fingerprint ?? "").localeCompare(b.fingerprint ?? "") ||
    a.title.localeCompare(b.title) ||
    (a.rule_id ?? "").localeCompare(b.rule_id ?? "") ||
    a.kind.localeCompare(b.kind) ||
    a.body.localeCompare(b.body) ||
    Number(a.suggestion === undefined) - Number(b.suggestion === undefined) ||
    (a.suggestion ?? "").localeCompare(b.suggestion ?? "") ||
    Number(a.suggestion_base === undefined) - Number(b.suggestion_base === undefined) ||
    Buffer.compare(Buffer.from(a.suggestion_base ?? ""), Buffer.from(b.suggestion_base ?? ""))
  );
}
function compareSeverityAndConfidence(a: Finding, b: Finding): number {
  return rank[a.severity] - rank[b.severity] || b.confidence - a.confidence;
}
function compareDuplicateFinding(a: Finding, b: Finding): number {
  return compareSeverityAndConfidence(a, b) || Number(Boolean(b.rule_id)) - Number(Boolean(a.rule_id));
}

function isReviewerFinding(finding: Finding): boolean {
  return finding.source !== "static" && finding.source !== "risk";
}

function attributionLane(finding: Finding): string {
  return finding.custom_agent_name?.trim() || "built-in";
}

function unionSeenIn(a: Finding["seen_in"], b: Finding["seen_in"]): Finding["seen_in"] {
  if (!a) return b;
  if (!b) return a;
  return { count: a.count + b.count, total: a.total + b.total };
}
interface ExceptionMatcher {
  id: string;
  rule_id?: string;
  aliases?: string[];
  pattern: string;
  matches: (file: string) => boolean;
}
function exceptionMatchers(learnings: Learning[] | undefined): ExceptionMatcher[] {
  return (learnings ?? [])
    .filter((learning) => learning.kind === "exception")
    .flatMap((learning) => {
      try {
        const pattern = normalizePattern(learning.pattern);
        return [
          {
            id: String(learning.id),
            ...(learning.rule_id ? { rule_id: learning.rule_id } : {}),
            ...(learning.aliases ? { aliases: learning.aliases } : {}),
            pattern,
            matches: picomatch(pattern, { dot: true }),
          },
        ];
      } catch {
        return [];
      }
    });
}
function matchingException(finding: Finding, exceptions: ExceptionMatcher[]): ExceptionMatcher | undefined {
  const file = normalizePath(finding.file);
  return exceptions
    .filter(
      (learning) =>
        learning.matches(file) &&
        (!learning.rule_id ||
          learning.rule_id === finding.rule_id ||
          (finding.rule_id !== undefined && learning.aliases?.includes(finding.rule_id))),
    )
    .sort(compareException)[0];
}
function compareException(a: ExceptionMatcher, b: ExceptionMatcher): number {
  return (
    Number(Boolean(b.rule_id)) - Number(Boolean(a.rule_id)) ||
    b.pattern.length - a.pattern.length ||
    b.pattern.split(/[\/]+/).length - a.pattern.split(/[\/]+/).length ||
    a.id.localeCompare(b.id)
  );
}
function normalizePattern(pattern: string): string {
  if (pattern === "") throw new Error("empty pattern");
  if (pattern.startsWith("/") || pattern.startsWith("~") || pattern.split(/[\/]+/).includes(".."))
    throw new Error("invalid pattern");
  return normalizePath(pattern);
}
function normalizePath(path: string): string {
  return path.replaceAll("\\", "/");
}
function tupleKey(finding: Finding): string {
  return [
    finding.source,
    finding.kind,
    finding.rule_id ?? "",
    finding.file,
    finding.line,
    finding.end_line ?? "",
    finding.title,
    finding.body,
    finding.suggestion ?? "",
  ].join("\0");
}
function locationKey(file: string, line: number, ruleId?: string): string {
  return ruleId ? `${file}\0${line}\0${ruleId}` : `${file}\0${line}`;
}
function riskMap(report?: RiskReport): Map<string, "high" | "medium" | "low"> {
  const out = new Map<string, "high" | "medium" | "low">();
  for (const entry of report?.entries ?? []) {
    const current = out.get(entry.file);
    if (!current || riskRank(entry.priority) < riskRank(current)) out.set(entry.file, entry.priority);
  }
  return out;
}
function riskRank(value: "high" | "medium" | "low"): number {
  return { high: 0, medium: 1, low: 2 }[value];
}
function defaultRisk(report?: RiskReport): "high" | "medium" | "low" {
  return report?.status === "partial" ? "medium" : "low";
}

async function sourceLine(cwd: string, path: string, line: number): Promise<string | undefined> {
  validatePath(path);
  if (!Number.isInteger(line) || line <= 0) throw new Error(`invalid line: ${line}`);
  try {
    const root = await realpath(cwd);
    const expected = resolve(root, path);
    const target = await realpath(expected);
    const targetRelative = relative(root, target);
    if (
      !targetRelative ||
      targetRelative.startsWith("..") ||
      isAbsolute(targetRelative) ||
      target !== expected
    )
      return undefined;
    const handle = await open(expected, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES) return undefined;
      const buffer = Buffer.alloc(stat.size);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const value = buffer.subarray(0, bytesRead).toString().split(/\r?\n/)[line - 1];
      return value?.trim() ? value : undefined;
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}
function validateFinding(finding: Finding): void {
  validatePath(finding.file);
  if (!Number.isInteger(finding.line) || finding.line <= 0) throw new Error(`invalid line: ${finding.line}`);
}
function validatePath(value: string): void {
  if (!value || value.startsWith("/") || value.split(/[\\/]+/).includes(".."))
    throw new Error(`invalid path: ${value}`);
}
