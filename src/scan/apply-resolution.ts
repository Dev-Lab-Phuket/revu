import type { ScanFindingInput, ScanFindingRow } from "../state/db.ts";
import type { ScanTreeSnapshot } from "./git-reader.ts";
import { scanPathFates } from "./renames.ts";
import type { ScanBlobMapper, ScanBlobReader, ScanFindingResolution } from "./resolve.ts";
import { resolveScanFinding } from "./resolve.ts";

export interface ScanResolutionApplyResult {
  results: ScanFindingResolution[];
  moved: number;
  fixed: number;
  unchanged: number;
  unavailable: number;
  skipped: number;
  fixed_fingerprints: string[];
  upserts: ScanFindingInput[];
}

export async function resolveAndApplyScanFindings(input: {
  repo: string;
  runId: string;
  head: string;
  now: string;
  complete: boolean;
  snapshot: ScanTreeSnapshot;
  findings: readonly ScanFindingRow[];
  reader: ScanBlobReader;
  mapper: ScanBlobMapper;
  signal?: AbortSignal;
}): Promise<ScanResolutionApplyResult> {
  const result: ScanResolutionApplyResult = {
    results: [],
    moved: 0,
    fixed: 0,
    unchanged: 0,
    unavailable: 0,
    skipped: 0,
    fixed_fingerprints: [],
    upserts: [],
  };
  const fates = await scanPathFates({
    repo: input.repo,
    head: input.head,
    findings: input.findings,
    paths: input.snapshot.paths,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  for (const finding of input.findings) {
    abort(input.signal);
    let resolution: ScanFindingResolution;
    try {
      resolution = await resolveScanFinding(
        finding,
        input.reader,
        input.mapper,
        input.complete && input.snapshot.complete,
        fates.get(finding.fingerprint),
      );
    } catch {
      abort(input.signal);
      resolution = { status: "unavailable", finding, reason: "reader" };
    }
    abort(input.signal);
    result.results.push(resolution);
    if (resolution.status === "unchanged") result.unchanged++;
    else if (resolution.status === "unavailable") result.unavailable++;
    else if (resolution.status === "fixed") {
      if (!input.complete || !input.snapshot.complete) {
        result.skipped++;
        continue;
      }
      result.fixed_fingerprints.push(finding.fingerprint);
      result.fixed++;
    } else {
      result.upserts.push(copy(finding, resolution, input));
      result.moved++;
    }
  }
  return result;
}
function abort(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason ?? new Error("scan resolution aborted");
}
function copy(
  row: ScanFindingRow,
  moved: Extract<ScanFindingResolution, { status: "moved" }>,
  input: { repo: string; runId: string; head: string; now: string },
): ScanFindingInput {
  return {
    repo: input.repo,
    fingerprint: row.fingerprint,
    run_id: input.runId,
    head_sha: input.head,
    original_path: row.original_path,
    original_blob: row.original_blob,
    original_line: row.original_line,
    original_end_line: row.original_end_line,
    current_path: moved.current_path,
    current_blob: moved.current_blob,
    current_line: moved.line,
    current_end_line: moved.end_line,
    rule_id: row.rule_id,
    source: row.source,
    kind: row.kind,
    severity: row.severity,
    title: row.title,
    body: row.body,
    suggestion: row.suggestion,
    confidence: row.confidence,
    verdict: row.verdict,
    owner: row.owner,
    owner_source: row.owner_source,
    now: input.now,
  };
}
