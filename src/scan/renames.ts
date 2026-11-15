import { git, isGitObjectId } from "../input/git.ts";
import type { ScanFindingRow } from "../state/db.ts";

const MAX_ANCHORS = 8;
const MAX_BYTES = 3 * 1024 * 1024;
const MAX_RECORDS = 5_000;
const TIMEOUT_MS = 10_000;

export type ScanPathFate =
  | Readonly<{ status: "renamed"; path: string }>
  | Readonly<{ status: "deleted" }>
  | Readonly<{ status: "unknown" }>;

type ParsedFates = Map<string, ScanPathFate>;

export async function scanPathFates(input: {
  repo: string;
  head: string;
  findings: readonly ScanFindingRow[];
  paths: ReadonlyMap<string, unknown>;
  signal?: AbortSignal;
}): Promise<Map<string, ScanPathFate>> {
  const result = new Map<string, ScanPathFate>();
  const candidates = input.findings.filter((finding) => !input.paths.has(finding.current_path));
  if (!candidates.length) return result;
  const groups = new Map<string, ScanFindingRow[]>();
  for (const finding of candidates) {
    const anchor = finding.last_seen_head;
    if (!isGitObjectId(anchor)) {
      result.set(finding.fingerprint, unknown());
      continue;
    }
    groups.set(anchor, [...(groups.get(anchor) ?? []), finding]);
  }
  const anchors = [...groups.entries()]
    .sort(
      ([leftAnchor, left], [rightAnchor, right]) =>
        right.length - left.length || (leftAnchor < rightAnchor ? -1 : Number(leftAnchor > rightAnchor)),
    )
    .slice(0, MAX_ANCHORS)
    .map(([anchor]) => anchor);
  for (const [anchor, findings] of groups) {
    if (!anchors.includes(anchor)) for (const finding of findings) result.set(finding.fingerprint, unknown());
  }
  if (!isGitObjectId(input.head)) {
    for (const anchor of anchors)
      for (const finding of groups.get(anchor) ?? []) result.set(finding.fingerprint, unknown());
    return result;
  }
  for (const anchor of anchors) {
    abort(input.signal);
    const findings = groups.get(anchor) ?? [];
    let fates: ParsedFates | undefined;
    try {
      if (!isGitObjectId(anchor)) throw new Error("invalid anchor");
      const verified = await git(
        input.repo,
        ["rev-parse", "--verify", "--quiet", `${anchor}^{commit}`],
        undefined,
        true,
        TIMEOUT_MS,
      );
      if (verified !== anchor) throw new Error("anchor unavailable");
      const output = await git(
        input.repo,
        [
          "-c",
          "diff.renames=true",
          "-c",
          "diff.renameLimit=20000",
          "diff",
          "--no-ext-diff",
          "--find-renames=50%",
          "--name-status",
          "-z",
          anchor,
          input.head,
        ],
        undefined,
        false,
        TIMEOUT_MS,
      );
      fates = parseScanPathFates(output);
    } catch {
      fates = undefined;
    }
    for (const finding of findings)
      result.set(finding.fingerprint, fates?.get(finding.current_path) ?? unknown());
  }
  return result;
}

export function parseScanPathFates(output: string): ParsedFates | undefined {
  if (Buffer.byteLength(output) > MAX_BYTES) return undefined;
  const fields = output.split("\0");
  if (fields.pop() !== "") return undefined;
  const fates = new Map<string, ScanPathFate>();
  const seen = new Set<string>();
  let records = 0;
  for (let index = 0; index < fields.length; records++) {
    if (records >= MAX_RECORDS) return undefined;
    const status = fields[index++];
    if (!status) return undefined;
    const rename = /^R\d{1,3}$/.test(status);
    const copy = /^C\d{1,3}$/.test(status);
    if (status === "R" || status === "C") return undefined;
    const from = fields[index++];
    if (!safePath(from) || seen.has(from)) return undefined;
    seen.add(from);
    if (rename || copy) {
      const to = fields[index++];
      if (!safePath(to)) return undefined;
      if (rename) fates.set(from, { status: "renamed", path: to });
      continue;
    }
    if (status === "D") {
      fates.set(from, { status: "deleted" });
      continue;
    }
    if (!/^[A-Z][0-9]*$/.test(status)) return undefined;
  }
  return fates;
}

function unknown(): ScanPathFate {
  return { status: "unknown" };
}
function abort(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason ?? new Error("scan rename resolution aborted");
}
function safePath(path: string | undefined): path is string {
  return (
    !!path &&
    !path.startsWith("/") &&
    !path.includes("\0") &&
    !path.includes("\\") &&
    path.split("/").every((part) => part && part !== "." && part !== "..")
  );
}
