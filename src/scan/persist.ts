import type { ScanFindingInput, ScanFindingRow, ScanWritePlan } from "../state/db.ts";
import type { Finding } from "../types.ts";
import { type ScanResolutionApplyResult, resolveAndApplyScanFindings } from "./apply-resolution.ts";
import { CODEOWNERS_MAX_BYTES, type Codeowners, parseCodeowners } from "./codeowners.ts";
import { prepareScanTreeSnapshot, scanBlobReader } from "./git-reader.ts";
import {
  type ScanIssueReconciliationResult,
  type ScanIssueVcs,
  canonicalScanIssueRepo,
  reconcileScanIssues,
} from "./issues.ts";
import { resolveOwnership } from "./ownership.ts";
import { type ScanBlobMapper, type ScanBlobReader, scanBlobMapper } from "./resolve.ts";
export interface ScanPersistenceState {
  listOpenScanFindings(repo: string): ScanFindingRow[];
  listScanFindings(repo: string, status?: "open" | "fixed"): ScanFindingRow[];
  listFixedScanFindingsWithOpenIssues(repo: string, limit: number): ScanFindingRow[];
  renewScanLease(repo: string, owner: string, now: string): boolean;
  applyScanWritePlan(plan: ScanWritePlan): { fixed: number; upserted: number };
  updateScanFindingIssue(
    repo: string,
    fingerprint: string,
    issue: { number: number | null; url: string | null; state: string | null },
    now: string,
  ): boolean;
}
export interface PersistScanFindingsInput {
  runId: string;
  repo: string;
  head: string;
  files: readonly string[];
  exclusions: readonly { file: string }[];
  findings: readonly Finding[];
  complete: boolean;
  state: ScanPersistenceState;
  now: string;
  owner: string;
  leaseNow: () => string;
  signal?: AbortSignal;
}
export interface PersistScanFindingsOptions {
  fallbackOwner?: string;
  githubRepo?: string;
  issues?: boolean;
  closeResolved?: boolean;
  vcs?: ScanIssueVcs;
  reader?: ScanBlobReader;
  mapper?: ScanBlobMapper;
}
export interface PersistScanFindingsResult {
  persisted: number;
  ownership: { codeowners: number; blame: number; fallback: number; none: number; diagnostics: string[] };
  resolution: ScanResolutionApplyResult;
  issues?: ScanIssueReconciliationResult;
  diagnostics: string[];
}
export async function persistScanFindings(
  input: PersistScanFindingsInput,
  options: PersistScanFindingsOptions = {},
): Promise<PersistScanFindingsResult> {
  abort(input.signal);
  const snapshot = await prepareScanTreeSnapshot(input.repo, input.head);
  if (!snapshot.complete || snapshot.head !== input.head) throw new Error("incomplete scan tree snapshot");
  const reader = scanBlobReader(input.repo, snapshot);
  const reviewed = new Set(input.files);
  const excluded = new Set(input.exclusions.map(({ file }) => file));
  const prior = input.state
    .listOpenScanFindings(input.repo)
    .filter((finding) => inScope(finding, reviewed, excluded, snapshot, input.complete));
  const resolution = await resolveAndApplyScanFindings({
    repo: input.repo,
    runId: input.runId,
    head: input.head,
    now: input.now,
    complete: input.complete,
    snapshot,
    findings: prior,
    reader: options.reader ?? scanBlobReader(input.repo, snapshot),
    mapper: options.mapper ?? scanBlobMapper(input.repo),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  const ownership = { codeowners: 0, blame: 0, fallback: 0, none: 0, diagnostics: [] as string[] };
  const codeowners = await snapshotCodeowners(reader);
  for (const diagnostic of codeowners.diagnostics) add(ownership.diagnostics, diagnostic);
  const diagnostics: string[] = [];
  const currentFingerprints = new Set<string>();
  const current: ScanFindingInput[] = [];
  let outsideReviewedScope = 0;
  for (const finding of [...input.findings].sort(byFinding)) {
    if (!finding.fingerprint) throw new Error("missing scan finding fingerprint");
    currentFingerprints.add(finding.fingerprint.toLowerCase());
    abort(input.signal);
    if (!reviewed.has(finding.file) || excluded.has(finding.file)) {
      outsideReviewedScope++;
      continue;
    }
    const entry = snapshot.paths.get(finding.file);
    if (!entry) throw new Error(`missing reviewed scan path: ${finding.file}`);
    const owner = await resolveOwnership({
      cwd: input.repo,
      file: finding.file,
      line: finding.line,
      head: input.head,
      ...(options.fallbackOwner === undefined ? {} : { fallbackOwner: options.fallbackOwner }),
      codeowners,
    });
    ownership[owner.source]++;
    for (const diagnostic of owner.diagnostics) add(ownership.diagnostics, diagnostic);
    current.push(toInput(input, finding, entry.oid, owner));
  }
  if (outsideReviewedScope) add(diagnostics, `scan findings outside reviewed scope: ${outsideReviewedScope}`);
  const plan: ScanWritePlan = {
    repo: input.repo,
    run_id: input.runId,
    head_sha: input.head,
    now: input.now,
    owner: input.owner,
    fixed: resolution.fixed_fingerprints,
    upserts: [...resolution.upserts, ...current],
  };
  abort(input.signal);
  input.state.applyScanWritePlan(plan);
  const newlyFixed = input.state
    .listScanFindings(input.repo, "fixed")
    .filter(
      (finding) =>
        resolution.fixed_fingerprints.includes(finding.fingerprint) &&
        !currentFingerprints.has(finding.fingerprint.toLowerCase()),
    );
  const fixed = [
    ...new Map(
      [...newlyFixed, ...input.state.listFixedScanFindingsWithOpenIssues(input.repo, 100)].map((finding) => [
        finding.fingerprint,
        finding,
      ]),
    ).values(),
  ];
  const active = input.state
    .listOpenScanFindings(input.repo)
    .filter((finding) => inScope(finding, reviewed, excluded, snapshot, input.complete));
  let issues: ScanIssueReconciliationResult | undefined;
  if (input.complete && options.issues && options.vcs && options.githubRepo) {
    let githubRepo: string;
    try {
      githubRepo = canonicalScanIssueRepo(options.githubRepo);
    } catch {
      add(diagnostics, "invalid GitHub repository; issues skipped");
      return { persisted: current.length, ownership, resolution, diagnostics };
    }
    if (!input.state.renewScanLease(input.repo, input.owner, input.leaseNow())) {
      add(diagnostics, "scan lease lost; issues skipped");
      return { persisted: current.length, ownership, resolution, diagnostics };
    }
    issues = await reconcileScanIssues({
      repo: githubRepo,
      complete: options.closeResolved ?? true,
      active,
      fixed,
      vcs: options.vcs,
      state: {
        updateScanFindingIssue: (_githubRepo, fingerprint, issue, now) =>
          input.state.updateScanFindingIssue(input.repo, fingerprint, issue, now),
      },
      now: input.now,
      guard: () => input.state.renewScanLease(input.repo, input.owner, input.leaseNow()),
    });
  } else if (options.issues) add(diagnostics, "issues skipped");
  return issues
    ? { persisted: current.length, ownership, resolution, issues, diagnostics }
    : { persisted: current.length, ownership, resolution, diagnostics };
}
function inScope(
  finding: Pick<ScanFindingRow, "current_path" | "current_blob">,
  reviewed: ReadonlySet<string>,
  excluded: ReadonlySet<string>,
  snapshot: { paths: ReadonlyMap<string, unknown>; blobs: ReadonlyMap<string, readonly string[]> },
  complete: boolean,
): boolean {
  if (excluded.has(finding.current_path)) return false;
  if (reviewed.has(finding.current_path)) return true;
  const paths = snapshot.blobs.get(finding.current_blob) ?? [];
  if (paths.length === 1 && reviewed.has(paths[0] as string)) return true;
  return complete && !snapshot.paths.has(finding.current_path) && !snapshot.blobs.has(finding.current_blob);
}
async function snapshotCodeowners(reader: ReturnType<typeof scanBlobReader>): Promise<Codeowners> {
  for (const path of [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"]) {
    const file = await reader.readCurrent(path, CODEOWNERS_MAX_BYTES);
    if (file.status === "missing") continue;
    if (file.status === "unavailable") return { path, rules: [], diagnostics: [`${path}: unavailable`] };
    if (Buffer.byteLength(file.text) >= CODEOWNERS_MAX_BYTES)
      return { path, rules: [], diagnostics: [`${path}: exceeds ${CODEOWNERS_MAX_BYTES} byte limit`] };
    return parseCodeowners(file.text, path);
  }
  return { rules: [], diagnostics: [] };
}
function toInput(
  input: PersistScanFindingsInput,
  finding: Finding,
  oid: string,
  owner: Awaited<ReturnType<typeof resolveOwnership>>,
): ScanFindingInput {
  if (!finding.fingerprint) throw new Error("missing scan finding fingerprint");
  return {
    repo: input.repo,
    fingerprint: finding.fingerprint,
    run_id: input.runId,
    head_sha: input.head,
    original_path: finding.file,
    original_blob: oid,
    original_line: finding.line,
    original_end_line: finding.end_line ?? null,
    current_path: finding.file,
    current_blob: oid,
    current_line: finding.line,
    current_end_line: finding.end_line ?? null,
    rule_id: finding.rule_id ?? null,
    source: finding.source,
    kind: finding.kind,
    severity: finding.severity,
    title: finding.title,
    body: finding.body,
    suggestion: finding.suggestion ?? null,
    confidence: finding.confidence,
    verdict: finding.verdict,
    owner: owner.owners[0] ?? null,
    owner_source: owner.source,
    now: input.now,
  };
}
function abort(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason ?? new Error("scan persistence aborted");
}
function byFinding(left: Finding, right: Finding): number {
  return left.fingerprint?.localeCompare(right.fingerprint ?? "") ?? left.file.localeCompare(right.file);
}
function add(target: string[], value: string): void {
  if (target.length < 50 && !target.includes(value)) target.push(value);
}
