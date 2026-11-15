import { REVIEWED_SOURCE_BYTES, git, gitTreeOutput, isGitObjectId } from "../input/git.ts";
import type { ScanBlobRead } from "./resolve.ts";

const TREE_ENTRY_LIMIT = 10_000;

export interface ScanTreeSnapshot {
  head: string;
  complete: boolean;
  paths: ReadonlyMap<string, { oid: string; mode: string }>;
  blobs: ReadonlyMap<string, readonly string[]>;
}

export async function prepareScanTreeSnapshot(repo: string, head: string): Promise<ScanTreeSnapshot> {
  if (!isGitObjectId(head)) throw new Error("invalid scan head");
  const resolved = await git(repo, ["rev-parse", "--verify", "--quiet", `${head}^{commit}`]);
  if (resolved !== head) throw new Error("scan head unavailable");
  return scanTreeSnapshot(head, await gitTreeOutput(repo, ["ls-tree", "-rz", "-r", "--full-tree", head]));
}

export function scanTreeSnapshot(head: string, output: string | null): ScanTreeSnapshot {
  if (output === null) throw new Error("scan tree too large");
  const entries = output.split("\0").filter(Boolean);
  if (entries.length > TREE_ENTRY_LIMIT) throw new Error("scan tree too large");
  const paths = new Map<string, { oid: string; mode: string }>();
  for (const entry of entries) {
    const tab = entry.indexOf("\t");
    const header = tab < 1 ? "" : entry.slice(0, tab);
    const path = tab < 1 ? "" : entry.slice(tab + 1);
    const match = /^(100644|100755) blob ([0-9a-f]{40}|[0-9a-f]{64})$/.exec(header);
    const mode = match?.[1];
    const oid = match?.[2];
    if (tab < 1 || !mode || !oid || !safePath(path) || paths.has(path))
      throw new Error("unsafe scan tree entry");
    paths.set(path, { mode, oid });
  }
  const ordered = new Map([...paths].sort(([left], [right]) => compareBytes(left, right)));
  const blobs = new Map<string, string[]>();
  for (const [path, entry] of ordered) blobs.set(entry.oid, [...(blobs.get(entry.oid) ?? []), path]);
  return {
    head,
    complete: true,
    paths: ordered,
    blobs: new Map([...blobs].map(([oid, names]) => [oid, names.sort(compareBytes)])),
  };
}

export function scanBlobReader(repo: string, snapshot: ScanTreeSnapshot) {
  const unavailable = (): ScanBlobRead => ({ status: "unavailable" });
  const read = async (oid: string, maxBytes = REVIEWED_SOURCE_BYTES): Promise<ScanBlobRead> => {
    if (!isGitObjectId(oid)) return unavailable();
    try {
      const size = Number(await git(repo, ["cat-file", "-s", oid]));
      if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes) return unavailable();
      const text = await git(repo, ["cat-file", "blob", oid], undefined, false);
      return text.includes("\0") || byteLength(text) > maxBytes
        ? unavailable()
        : { status: "present", oid, text };
    } catch {
      return unavailable();
    }
  };
  return {
    async readCurrent(path: string, maxBytes = REVIEWED_SOURCE_BYTES) {
      const entry = snapshot.paths.get(path);
      return entry ? read(entry.oid, maxBytes) : ({ status: "missing" } as const);
    },
    readBlob: read,
    pathsForBlob: (oid: string) => snapshot.blobs.get(oid),
  };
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
function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}
function compareBytes(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}
