import type { ScanFindingRow } from "../state/db.ts";
import type { VcsIssue, VcsIssueCreate, VcsIssueListResult, VcsIssueUpdate } from "../vcs/provider.ts";

export const SCAN_ISSUE_BODY_LIMIT = 60_000;
export const SCAN_ISSUE_MAX_FINDINGS = 100;
export const SCAN_ISSUE_MAX_ISSUES = 500;
export const SCAN_ISSUE_MAX_DIAGNOSTICS = 50;

export interface ScanIssueVcs {
  listIssues?(repo: string): Promise<VcsIssueListResult | VcsIssue[]>;
  createIssue?(repo: string, issue: VcsIssueCreate): Promise<VcsIssue>;
  updateIssue?(repo: string, number: number, patch: VcsIssueUpdate): Promise<VcsIssue>;
}

export interface ScanIssueState {
  updateScanFindingIssue(
    repo: string,
    fingerprint: string,
    issue: { number: number | null; url: string | null; state: string | null },
    now: string,
  ): boolean;
}

export interface ScanIssueReconciliationInput {
  repo: string;
  complete: boolean;
  active: readonly ScanFindingRow[];
  fixed: readonly ScanFindingRow[];
  vcs: ScanIssueVcs;
  state: ScanIssueState;
  now: string;
  guard: () => boolean;
}

export interface ScanIssueReconciliationResult {
  status: "ok" | "skipped" | "invalid";
  created: number[];
  updated: number[];
  closed: number[];
  skipped: { fingerprint: string; reason: string }[];
  errors: {
    fingerprint: string;
    operation: "list" | "create" | "update" | "close" | "persist";
    message: string;
  }[];
  diagnostics: string[];
}

const START = "<!-- revu:managed:start -->";
const END = "<!-- revu:managed:end -->";
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const FINGERPRINT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const SCAN_IDENTITY = /<!-- revu:scan:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+:(?:[0-9a-f]{40}|[0-9a-f]{64}) -->/i;

export async function reconcileScanIssues(
  input: ScanIssueReconciliationInput,
): Promise<ScanIssueReconciliationResult> {
  const result = emptyResult();
  let repo: string;
  try {
    repo = canonicalScanIssueRepo(input.repo);
    validateRows(input.active, input.fixed);
  } catch (error) {
    result.status = "invalid";
    diagnostic(result, safeMessage(error));
    return result;
  }

  const listIssues = input.vcs.listIssues?.bind(input.vcs);
  const createIssue = input.vcs.createIssue?.bind(input.vcs);
  const updateIssue = input.vcs.updateIssue?.bind(input.vcs);
  if (!listIssues || !createIssue || !updateIssue) {
    result.status = "skipped";
    diagnostic(result, "issue capability unavailable");
    return result;
  }

  if (!guard(input, result)) return result;
  let listed: VcsIssueListResult;
  try {
    const response = await listIssues(repo);
    listed = Array.isArray(response) ? { issues: response, complete: true } : response;
    if (!listed.complete) {
      result.status = "skipped";
      diagnostic(result, "issue listing incomplete");
      return result;
    }
  } catch (error) {
    result.status = "skipped";
    errorFor(result, "*", "list", error);
    return result;
  }
  const issues = boundIssues(listed.issues);

  const active = [...input.active].sort(byFingerprint).slice(0, SCAN_ISSUE_MAX_FINDINGS);
  const fixed = [...input.fixed].sort(byFingerprint).slice(0, SCAN_ISSUE_MAX_FINDINGS);
  if (input.active.length > active.length || input.fixed.length > fixed.length) {
    diagnostic(result, "findings capped");
  }

  for (const finding of active) {
    if (!guard(input, result)) return result;
    await reconcileActive(repo, finding, issues, input, result, createIssue, updateIssue);
  }
  for (const finding of fixed) {
    if (!guard(input, result)) return result;
    await reconcileFixed(repo, finding, issues, input, result, updateIssue);
  }
  return result;
}

export function canonicalScanIssueRepo(repo: string): string {
  if (!REPO.test(repo)) {
    throw new Error("invalid repo");
  }
  return repo.toLowerCase();
}

export function scanIssueMarker(repo: string, fingerprint: string): string {
  const canonical = canonicalScanIssueRepo(repo);
  if (!FINGERPRINT.test(fingerprint)) {
    throw new Error("invalid fingerprint");
  }
  return `<!-- revu:scan:${canonical}:${fingerprint.toLowerCase()} -->`;
}

export function hasScanIssueIdentity(body: string): boolean {
  return SCAN_IDENTITY.test(body);
}

export function scanIssueManagedBody(finding: ScanFindingRow): string {
  return boundedBody(
    [
      START,
      `### ${plain(finding.severity)}: ${plain(finding.title)}`,
      "",
      `Location: ${plain(finding.current_path)}:${finding.current_line}`,
      finding.owner
        ? `Owner: ${plain(finding.owner)} (${plain(finding.owner_source)})`
        : `Owner source: ${plain(finding.owner_source)}`,
      "",
      plain(finding.body),
      END,
    ].join("\n"),
  );
}

async function reconcileActive(
  repo: string,
  finding: ScanFindingRow,
  issues: VcsIssue[],
  input: ScanIssueReconciliationInput,
  result: ScanIssueReconciliationResult,
  createIssue: (repo: string, issue: VcsIssueCreate) => Promise<VcsIssue>,
  updateIssue: (repo: string, number: number, patch: VcsIssueUpdate) => Promise<VcsIssue>,
): Promise<void> {
  const fingerprint = finding.fingerprint.toLowerCase();
  const marker = scanIssueMarker(repo, fingerprint);
  const match = issueFor(finding, marker, issues, result);
  const title = boundedTitle(finding.title);
  const managed = scanIssueManagedBody(finding);
  if (!match || match.state === "closed") {
    try {
      const created = await createIssue(repo, {
        title,
        body: boundedBody(`${marker}\n\n${managed}`),
      });
      issues.push(created);
      result.created.push(created.number);
      persist(input, repo, finding, created, result);
    } catch (error) {
      errorFor(result, fingerprint, "create", error);
    }
    return;
  }
  const projected = replaceManaged(match.body, managed);
  if (projected === null) {
    skip(result, fingerprint, "malformed managed section");
    return;
  }
  if (match.title === title && projected === match.body) {
    if (needsPersist(finding, match)) persist(input, repo, finding, match, result);
    return;
  }
  try {
    const updated = await updateIssue(repo, match.number, {
      ...(match.title === title ? {} : { title }),
      ...(projected === match.body ? {} : { body: projected }),
    });
    result.updated.push(updated.number);
    persist(input, repo, finding, updated, result);
  } catch (error) {
    errorFor(result, fingerprint, "update", error);
  }
}

async function reconcileFixed(
  repo: string,
  finding: ScanFindingRow,
  issues: VcsIssue[],
  input: ScanIssueReconciliationInput,
  result: ScanIssueReconciliationResult,
  updateIssue: (repo: string, number: number, patch: VcsIssueUpdate) => Promise<VcsIssue>,
): Promise<void> {
  const fingerprint = finding.fingerprint.toLowerCase();
  if (!input.complete) {
    skip(result, fingerprint, "incomplete scan");
    return;
  }
  const matches = issues
    .filter((issue) => issue.body.includes(scanIssueMarker(repo, fingerprint)))
    .sort(byNumber);
  const [first] = matches;
  if (!first) {
    skip(result, fingerprint, "no marker issue");
    return;
  }
  if (matches.length > 1) {
    skip(result, fingerprint, "duplicate marker issue");
    diagnostic(result, `duplicate marker ${fingerprint}`);
    return;
  }
  if (first.state !== "open") {
    skip(result, fingerprint, "closed issue");
    return;
  }
  try {
    const closed = await updateIssue(repo, first.number, {
      state: "closed",
      state_reason: "completed",
    });
    result.closed.push(closed.number);
    persist(input, repo, finding, closed, result);
  } catch (error) {
    errorFor(result, fingerprint, "close", error);
  }
}

function issueFor(
  finding: ScanFindingRow,
  marker: string,
  issues: VcsIssue[],
  result: ScanIssueReconciliationResult,
): VcsIssue | undefined {
  const persisted =
    finding.issue_number === null
      ? undefined
      : issues.find((issue) => issue.number === finding.issue_number && issue.body.includes(marker));
  const matches = issues.filter((issue) => issue.body.includes(marker)).sort(byNumber);
  if (matches.length > 1) {
    skip(result, finding.fingerprint.toLowerCase(), "duplicate marker issue");
    diagnostic(result, `duplicate marker ${finding.fingerprint.toLowerCase()}`);
  }
  return persisted?.state === "open"
    ? persisted
    : (matches.find((issue) => issue.state === "open") ?? persisted ?? matches[0]);
}

function replaceManaged(body: string, managed: string): string | null {
  const starts = occurrences(body, START);
  const ends = occurrences(body, END);
  if (starts === 0 && ends === 0) return null;
  if (starts !== 1 || ends !== 1) {
    return null;
  }
  const start = body.indexOf(START);
  const end = body.indexOf(END, start + START.length);
  return end < start ? null : boundedBody(`${body.slice(0, start)}${managed}${body.slice(end + END.length)}`);
}

function persist(
  input: ScanIssueReconciliationInput,
  repo: string,
  finding: ScanFindingRow,
  issue: VcsIssue,
  result: ScanIssueReconciliationResult,
): void {
  try {
    if (
      !input.state.updateScanFindingIssue(
        repo,
        finding.fingerprint,
        { number: issue.number, url: issue.html_url, state: issue.state },
        input.now,
      )
    ) {
      throw new Error("finding no longer exists");
    }
  } catch (error) {
    errorFor(result, finding.fingerprint.toLowerCase(), "persist", error);
  }
}

function guard(input: ScanIssueReconciliationInput, result: ScanIssueReconciliationResult): boolean {
  if (input.guard()) return true;
  result.status = "skipped";
  diagnostic(result, "scan lease lost; remaining issue mutations skipped");
  return false;
}

function validateRows(active: readonly ScanFindingRow[], fixed: readonly ScanFindingRow[]): void {
  const activeSet = new Set<string>();
  for (const row of active) {
    const fingerprint = validFingerprint(row.fingerprint);
    if (activeSet.has(fingerprint)) {
      throw new Error("duplicate active fingerprint");
    }
    activeSet.add(fingerprint);
  }
  const fixedSet = new Set<string>();
  for (const row of fixed) {
    const fingerprint = validFingerprint(row.fingerprint);
    if (fixedSet.has(fingerprint)) {
      throw new Error("duplicate fixed fingerprint");
    }
    if (activeSet.has(fingerprint)) {
      throw new Error("active/fixed fingerprint overlap");
    }
    fixedSet.add(fingerprint);
    if (row.status !== "fixed") {
      throw new Error("fixed row status invalid");
    }
  }
}

function validFingerprint(value: string): string {
  if (!FINGERPRINT.test(value)) {
    throw new Error("invalid fingerprint");
  }
  return value.toLowerCase();
}

function plain(value: string): string {
  let out = "";
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 127) {
      out += " ";
      continue;
    }
    out += "\\*_{}[]()<>#+.!|&".includes(char) || char === String.fromCharCode(96) ? `\\${char}` : char;
  }
  return out.replace(/\s+/g, " ").trim() || "(empty)";
}

function boundedTitle(value: string): string {
  return truncate(plain(value), 240) || "Scan finding";
}

function boundedBody(value: string): string {
  if (Buffer.byteLength(value, "utf8") <= SCAN_ISSUE_BODY_LIMIT) return value;
  const starts = occurrences(value, START);
  const ends = occurrences(value, END);
  if (starts !== 1 || ends !== 1) {
    return `${truncate(value, SCAN_ISSUE_BODY_LIMIT - 24)}\n[revu: body truncated]`;
  }
  const start = value.indexOf(START);
  const end = value.indexOf(END, start + START.length);
  if (end < start) return `${truncate(value, SCAN_ISSUE_BODY_LIMIT - 24)}\n[revu: body truncated]`;
  const prefix = value.slice(0, start);
  const managed = value.slice(start + START.length, end);
  const suffix = value.slice(end + END.length);
  const marker = prefix.match(/<!-- revu:scan:[^>]*-->/)?.[0] ?? "";
  const humanPrefix = marker ? prefix.replace(marker, "") : prefix;
  const notice = "\n[revu: body truncated]\n";
  const available =
    SCAN_ISSUE_BODY_LIMIT -
    Buffer.byteLength(notice) -
    Buffer.byteLength(START) -
    Buffer.byteLength(END) -
    Buffer.byteLength(marker);
  const section = truncate(managed, available);
  const human = Math.max(0, available - Buffer.byteLength(section));
  const prefixHalf = Math.min(Buffer.byteLength(humanPrefix), Math.ceil(human / 2));
  const suffixRoom = Math.min(Buffer.byteLength(suffix), human - prefixHalf);
  const prefixRoom = Math.min(Buffer.byteLength(humanPrefix), human - suffixRoom);
  return `${truncate(humanPrefix, prefixRoom)}${marker}${START}${section}${END}${truncate(suffix, suffixRoom)}${notice}`;
}

function needsPersist(finding: ScanFindingRow, issue: VcsIssue): boolean {
  return (
    finding.issue_number !== issue.number ||
    finding.issue_url !== issue.html_url ||
    finding.issue_state !== issue.state
  );
}

function truncate(value: string, room: number): string {
  const chars: string[] = [];
  let bytes = 0;
  for (const char of value) {
    const size = Buffer.byteLength(char, "utf8");
    if (bytes + size > room) break;
    chars.push(char);
    bytes += size;
  }
  return chars.join("");
}

function occurrences(value: string, needle: string): number {
  return value.split(needle).length - 1;
}

function boundIssues(issues: readonly VcsIssue[]): VcsIssue[] {
  const retained = issues.filter((issue) => issue.body.includes(START) || hasScanIssueIdentity(issue.body));
  const unrelated = issues
    .filter((issue) => !issue.body.includes(START) && !hasScanIssueIdentity(issue.body))
    .slice(0, SCAN_ISSUE_MAX_ISSUES);
  return [...retained, ...unrelated].sort(byNumber);
}

function byNumber(a: VcsIssue, b: VcsIssue): number {
  return a.number - b.number;
}

function byFingerprint(a: ScanFindingRow, b: ScanFindingRow): number {
  return a.fingerprint.localeCompare(b.fingerprint);
}

function emptyResult(): ScanIssueReconciliationResult {
  return {
    status: "ok",
    created: [],
    updated: [],
    closed: [],
    skipped: [],
    errors: [],
    diagnostics: [],
  };
}

function skip(result: ScanIssueReconciliationResult, fingerprint: string, reason: string): void {
  if (result.skipped.length < SCAN_ISSUE_MAX_DIAGNOSTICS) {
    result.skipped.push({ fingerprint, reason });
  }
}

function diagnostic(result: ScanIssueReconciliationResult, message: string): void {
  if (result.diagnostics.length < SCAN_ISSUE_MAX_DIAGNOSTICS && !result.diagnostics.includes(message)) {
    result.diagnostics.push(message);
  }
}

function errorFor(
  result: ScanIssueReconciliationResult,
  fingerprint: string,
  operation: ScanIssueReconciliationResult["errors"][number]["operation"],
  error: unknown,
): void {
  if (result.errors.length < SCAN_ISSUE_MAX_DIAGNOSTICS) {
    result.errors.push({
      fingerprint,
      operation,
      message: safeMessage(error),
    });
  }
}

function safeMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "operation failed";
  return plain(message).slice(0, 200) || "operation failed";
}
