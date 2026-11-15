import type { CreateCommitFile, PrInfo, VcsProvider } from "../vcs/provider.ts";
import { safeGitBranch } from "./identity.ts";

const FIX_AUTHOR = { name: "Revu", email: "revu[bot]@users.noreply.github.com" };
const SHA = /^[0-9a-f]{40}$/i;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const DENIED_PATH = /^(?:\.git(?:\/|$)|\.github(?:\/|$)|engine(?:\/|$)|\.revu\.yaml$|\.coderabbit\.yaml$)/i;

export class PublicationAborted extends Error {
  constructor() {
    super("publication aborted");
  }
}

export interface PreparedFixPublication {
  provider: VcsProvider;
  snapshot: PrInfo;
  branch: string;
  message: string;
  receipt_created_at: string;
  parent_tree_sha: string;
  files: CreateCommitFile[];
  diff_bytes: number;
  limits: { max_files: number; max_diff_bytes: number };
  record: (publication: { branch: string; commit_sha: string }) => boolean | Promise<boolean>;
  signal?: AbortSignal;
}
export interface PreparedFixPublicationResult {
  branch: string;
  commit_sha: string;
  tree_sha: string;
  ref_status: "created" | "exists";
}

export async function publishPreparedFix(
  input: PreparedFixPublication,
): Promise<PreparedFixPublicationResult> {
  validate(input);
  throwIfAborted(input.signal);
  const { provider, snapshot } = input;
  const create = provider.createCommitFromFiles;
  const compare = provider.compareCommits;
  const createRef = provider.createRef;
  if (!create || !compare || !createRef) throw new Error("prepared fix publication capability unavailable");
  await checkpoint(provider, snapshot);
  const author = { ...FIX_AUTHOR, date: input.receipt_created_at };
  throwIfAborted(input.signal);
  const commit = await create.call(provider, {
    repo: snapshot.repo,
    parent_sha: snapshot.head_sha,
    files: input.files,
    message: input.message,
    author,
  });
  if (
    !sha(commit.commit_sha) ||
    !sha(commit.tree_sha) ||
    !sha(commit.base_tree_sha) ||
    commit.base_tree_sha.toLowerCase() !== input.parent_tree_sha.toLowerCase() ||
    commit.blob_count !== input.files.length
  )
    throw new Error("prepared fix commit proof mismatch");
  const comparison = await compare.call(provider, snapshot.repo, snapshot.head_sha, commit.commit_sha);
  const expected = input.files.map((file) => file.path);
  const actual = comparison.files.map((file) => file.path).sort(comparePath);
  if (
    comparison.ahead_by !== 1 ||
    comparison.total_commits !== 1 ||
    comparison.files.length !== expected.length ||
    comparison.files.some((file) => file.status !== "modified" || file.previous_path !== undefined) ||
    actual.some((path, index) => path !== expected[index])
  )
    throw new Error("prepared fix comparison mismatch");
  await checkpoint(provider, snapshot);
  throwIfAborted(input.signal);
  let recorded = false;
  for (let attempt = 0; attempt < 2 && !recorded; attempt += 1) {
    try {
      recorded = (await input.record({ branch: input.branch, commit_sha: commit.commit_sha })) === true;
    } catch {
      // Receipt writes are idempotent; retry once before exposing the ref.
    }
  }
  if (!recorded) throw new Error("prepared fix publication receipt failed");
  const ref = await createRef.call(provider, snapshot.repo, input.branch, commit.commit_sha);
  if (
    (ref.status !== "created" && ref.status !== "exists") ||
    !sha(ref.sha) ||
    ref.sha.toLowerCase() !== commit.commit_sha.toLowerCase()
  )
    throw new Error("prepared fix ref mismatch");
  return {
    branch: input.branch,
    commit_sha: commit.commit_sha,
    tree_sha: commit.tree_sha,
    ref_status: ref.status,
  };
}

async function checkpoint(provider: VcsProvider, snapshot: PrInfo): Promise<void> {
  const actual = await provider.prInfo({ repo: snapshot.repo, number: snapshot.number });
  if (!sameSnapshot(actual, snapshot)) throw new Error("prepared fix PR snapshot changed");
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new PublicationAborted();
}

function validate(input: PreparedFixPublication): void {
  const { provider, snapshot, files, limits } = input;
  if (
    !provider ||
    typeof provider.prInfo !== "function" ||
    typeof provider.createCommitFromFiles !== "function" ||
    typeof provider.compareCommits !== "function" ||
    typeof provider.createRef !== "function" ||
    typeof input.record !== "function"
  )
    throw new Error("prepared fix publication capability unavailable");
  if (
    !snapshot ||
    !safeRepo(snapshot.repo) ||
    !Number.isSafeInteger(snapshot.number) ||
    snapshot.number <= 0 ||
    !sha(snapshot.base_sha) ||
    !sha(snapshot.head_sha) ||
    !safeRef(snapshot.base_ref) ||
    !safeRef(snapshot.head_ref) ||
    snapshot.head_repo !== snapshot.repo ||
    snapshot.is_cross_repository !== false ||
    !sha(input.parent_tree_sha) ||
    !canonicalDate(input.receipt_created_at) ||
    !safeBranch(input.branch) ||
    !safeMessage(input.message) ||
    !Number.isSafeInteger(limits?.max_files) ||
    !Number.isSafeInteger(limits?.max_diff_bytes) ||
    limits.max_files <= 0 ||
    limits.max_diff_bytes <= 0 ||
    !Number.isSafeInteger(input.diff_bytes) ||
    input.diff_bytes <= 0 ||
    input.diff_bytes > limits.max_diff_bytes ||
    !Array.isArray(files) ||
    files.length === 0 ||
    files.length > limits.max_files
  )
    throw new Error("invalid prepared fix publication");
  let previous = "";
  for (const file of files) {
    if (
      !file ||
      !safePath(file.path) ||
      DENIED_PATH.test(file.path) ||
      comparePath(file.path, previous) <= 0 ||
      (file.mode !== "100644" && file.mode !== "100755") ||
      !utf8(file.text)
    )
      throw new Error("invalid prepared fix file");
    previous = file.path;
  }
}

function sameSnapshot(actual: PrInfo, expected: PrInfo): boolean {
  return (
    actual.repo === expected.repo &&
    actual.number === expected.number &&
    actual.base_sha === expected.base_sha &&
    actual.head_sha === expected.head_sha &&
    actual.base_ref === expected.base_ref &&
    actual.head_ref === expected.head_ref &&
    actual.head_repo === expected.head_repo &&
    actual.is_cross_repository === expected.is_cross_repository
  );
}

function sha(value: unknown): value is string {
  return typeof value === "string" && SHA.test(value);
}

function safeRepo(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value);
}

function safePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    !value.startsWith("/") &&
    !value.includes("\\") &&
    !value.split("/").some((part) => !part || part === "." || part === "..")
  );
}

function comparePath(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

function safeRef(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9._/-]+$/.test(value) &&
    !value.startsWith("-") &&
    !value.includes("..") &&
    !value.includes("//")
  );
}

function safeBranch(value: unknown): value is string {
  return safeGitBranch(value, 120);
}

function safeMessage(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    Buffer.byteLength(value, "utf8") <= 4096 &&
    ![...value].some((character) => {
      const code = character.charCodeAt(0);
      return code <= 0x1f || code === 0x7f;
    })
  );
}

function canonicalDate(value: unknown): value is string {
  if (typeof value !== "string" || !ISO.test(value)) return false;
  const iso = new Date(value).toISOString();
  return value === iso || value === iso.replace(".000Z", "Z");
}

function utf8(value: unknown): value is string {
  if (typeof value !== "string" || value.includes("\0")) return false;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(new TextEncoder().encode(value)) === value;
  } catch {
    return false;
  }
}
