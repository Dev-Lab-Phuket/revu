import { type LineMapResult, mapBlobToBlob } from "../diff/map.ts";
import { REVIEWED_SOURCE_BYTES, isGitObjectId } from "../input/git.ts";
import type { ScanFindingRow } from "../state/db.ts";
import type { ScanPathFate } from "./renames.ts";

export type ScanBlobRead =
  | Readonly<{ status: "present"; oid: string; text: string }>
  | Readonly<{ status: "missing" }>
  | Readonly<{ status: "unavailable" }>;

export interface ScanBlobReader {
  readCurrent(path: string): Promise<ScanBlobRead>;
  readBlob(oid: string): Promise<ScanBlobRead>;
  pathsForBlob?(oid: string): readonly string[] | undefined;
}

export type ScanBlobMapper = (oldBlob: string, newBlob: string) => Promise<LineMapResult>;
type ScanMapStatus = ReturnType<LineMapResult["mapLine"]>["status"] | "deleted";

export interface ScanBlobMapResult {
  status: LineMapResult["status"];
  mapLine(line: number): { line: number; status: ScanMapStatus };
}

export type ScanFindingResolution =
  | Readonly<{ status: "unchanged"; finding: ScanFindingRow }>
  | Readonly<{
      status: "moved";
      finding: ScanFindingRow;
      current_path: string;
      current_blob: string;
      line: number;
      end_line: number | null;
    }>
  | Readonly<{ status: "fixed"; finding: ScanFindingRow; reason: "deleted" | "unmapped" }>
  | Readonly<{
      status: "unavailable";
      finding: ScanFindingRow;
      reason: "path" | "oid" | "coordinates" | "reader" | "blob" | "mapping" | "rename";
    }>;

/** Bind existing bounded git blob mapping at the integration boundary. */
export function scanBlobMapper(repoPath: string): ScanBlobMapper {
  return (oldBlob, newBlob) => mapBlobToBlob(repoPath, oldBlob, newBlob);
}

export async function resolveScanFinding(
  finding: ScanFindingRow,
  reader: ScanBlobReader,
  mapper: ScanBlobMapper,
  complete = false,
  fate?: ScanPathFate,
): Promise<ScanFindingResolution> {
  if (!isGitObjectId(finding.current_blob)) return unavailable(finding, "oid");
  if (!validCoordinates(finding.current_line, finding.current_end_line))
    return unavailable(finding, "coordinates");

  if (!safePath(finding.current_path)) return unavailable(finding, "path");
  let path = finding.current_path;
  let current: ScanBlobRead;
  try {
    current = await reader.readCurrent(path);
  } catch {
    return unavailable(finding, "reader");
  }
  if (current.status === "unavailable") return unavailable(finding, "reader");
  if (current.status === "missing") {
    if (fate?.status === "renamed" && safePath(fate.path)) path = fate.path;
    else {
      let candidates: readonly string[] = [];
      if (reader.pathsForBlob) {
        try {
          candidates = (reader.pathsForBlob(finding.current_blob) ?? []).filter(safePath);
        } catch {
          return unavailable(finding, "reader");
        }
      }
      if (candidates.length === 1) path = candidates[0] as string;
      else if (candidates.length > 1) return unavailable(finding, "path");
      else if (fate?.status === "deleted" && complete) return { status: "fixed", finding, reason: "deleted" };
      else return unavailable(finding, "rename");
    }
    try {
      current = await reader.readCurrent(path);
    } catch {
      return unavailable(finding, "reader");
    }
    if (current.status !== "present") return unavailable(finding, "rename");
  }
  if (!isGitObjectId(current.oid)) return unavailable(finding, "oid");
  if (current.oid === finding.current_blob) {
    if (
      !boundedText(current.text) ||
      !withinLines(finding.current_line, finding.current_end_line, current.text)
    )
      return unavailable(finding, "coordinates");
    return path === finding.current_path
      ? { status: "unchanged", finding }
      : moved(finding, path, current.oid, finding.current_line, finding.current_end_line);
  }

  let old: ScanBlobRead;
  try {
    old = await reader.readBlob(finding.current_blob);
  } catch {
    return unavailable(finding, "reader");
  }
  if (
    old.status !== "present" ||
    !boundedText(old.text) ||
    !withinLines(finding.current_line, finding.current_end_line, old.text)
  )
    return unavailable(finding, "blob");

  let map: ScanBlobMapResult;
  try {
    map = await mapper(finding.current_blob, current.oid);
  } catch {
    return unavailable(finding, "mapping");
  }
  if (!map || !["unchanged", "changed", "renamed"].includes(map.status))
    return unavailable(finding, "mapping");

  const end = finding.current_end_line ?? finding.current_line;
  const mapped = Array.from({ length: end - finding.current_line + 1 }, (_, index) =>
    map.mapLine(finding.current_line + index),
  );
  if (mapped.every((point) => point?.status === "deleted"))
    return { status: "fixed", finding, reason: "unmapped" };
  if (mapped.some((point) => !validPoint(point)) || !monotonic(mapped))
    return unavailable(finding, "mapping");
  const line = mapped[0]?.line;
  const endLine = mapped.at(-1)?.line;
  if (
    line === undefined ||
    endLine === undefined ||
    !boundedText(current.text) ||
    !withinLines(line, endLine, current.text)
  )
    return unavailable(finding, "coordinates");
  return moved(finding, path, current.oid, line, finding.current_end_line === null ? null : endLine);
}

export async function resolveScanFindings(
  findings: readonly ScanFindingRow[],
  reader: ScanBlobReader,
  mapper: ScanBlobMapper,
  complete = false,
  fates?: ReadonlyMap<string, ScanPathFate>,
): Promise<ScanFindingResolution[]> {
  const results: ScanFindingResolution[] = [];
  for (const finding of findings) {
    try {
      results.push(
        await resolveScanFinding(finding, reader, mapper, complete, fates?.get(finding.fingerprint)),
      );
    } catch {
      results.push(unavailable(finding, "reader"));
    }
  }
  return results;
}

function moved(
  finding: ScanFindingRow,
  current_path: string,
  current_blob: string,
  line: number,
  end_line: number | null,
): ScanFindingResolution {
  return { status: "moved", finding, current_path, current_blob, line, end_line };
}
function unavailable(
  finding: ScanFindingRow,
  reason: Extract<ScanFindingResolution, { status: "unavailable" }>["reason"],
): ScanFindingResolution {
  return { status: "unavailable", finding, reason };
}
function safePath(path: string): boolean {
  return (
    path.length > 0 &&
    !path.includes("\0") &&
    !path.startsWith("/") &&
    !path.includes("\\") &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}
function validCoordinates(line: number, endLine: number | null): boolean {
  return (
    Number.isSafeInteger(line) &&
    line > 0 &&
    (endLine === null || (Number.isSafeInteger(endLine) && endLine >= line))
  );
}
function boundedText(text: string | undefined): text is string {
  return (
    typeof text === "string" &&
    !text.includes("\0") &&
    new TextEncoder().encode(text).byteLength <= REVIEWED_SOURCE_BYTES
  );
}
function withinLines(line: number, endLine: number | null, text: string): boolean {
  return (endLine ?? line) <= lineCount(text);
}
function lineCount(text: string): number {
  return text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;
}
function validPoint(
  point: { line: number; status: ScanMapStatus } | undefined,
): point is { line: number; status: Exclude<ScanMapStatus, "deleted"> } {
  return (
    !!point &&
    Number.isSafeInteger(point.line) &&
    point.line > 0 &&
    ["unchanged", "moved", "in_changed_hunk"].includes(point.status)
  );
}
function monotonic(points: readonly { line: number }[]): boolean {
  for (let index = 1; index < points.length; index++) {
    const previous = points[index - 1];
    const point = points[index];
    if (!previous || !point || previous.line >= point.line) return false;
  }
  return true;
}
