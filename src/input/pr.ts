import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { SuggestionHunk } from "../output/suggestion.ts";
import { parseGithubOrigin } from "../path.ts";
import { isStrongerProfile } from "../profile.ts";
import type { DiffHunk, ReviewInput } from "../types.ts";
import type { PrRef, VcsProvider } from "../vcs/provider.ts";
import {
  type PreparedReviewInput,
  baseTreeReader,
  changedFiles,
  cleanupAfterFailure,
  cleanupWorktree,
  git,
  gitObjectExists,
  listGitTreeBlobs,
  mergeBase,
  parseUnifiedDiff,
  preparedChanges,
  resolveGitCommitTree,
} from "./git.ts";
import { type SelectionOptions, selectReviewInput } from "./selection.ts";

const FETCH_TIMEOUT_MS = 60_000;
export interface PreparedPrInput extends PreparedReviewInput {
  scope: "full" | "incremental";
  scope_reason?: string;
  /** Incremental paths, including changes without reviewable hunks; absent for full scope. */
  scoped_files?: readonly string[];
  /** Full base..head added lines, retained even when review hunks are incremental. */
  full_added_lines: Map<string, number[]>;
  /** Full unfiltered comparison spans, never incremental task hunks. Absent in legacy injected inputs. */
  full_hunk_spans?: ReadonlyMap<string, readonly SuggestionHunk[]>;
  /** GitHub PR base SHA, retained separately from the merge base. */
  target_base_sha: string;
  head_tree_oid?: string | null;
  head_blobs?: Map<string, string> | null;
  delta_hunks?: DiffHunk[];
  delta_unverifiable_files?: ReadonlySet<string>;
}
export interface PreparePrOptions {
  incrementalFrom?: string;
  reviewedBaseSha?: string | null;
  reviewedTreeOid?: string | null;
  reviewedBlobs?: ReadonlyMap<string, string> | null;
  full?: boolean;
  fresh?: boolean;
  requestedProfile?: string;
  reviewedProfile?: string | null;
  selectionOptions?: SelectionOptions;
  fetchTimeoutMs?: number;
}
export async function preparePrInput(
  repo: string,
  ref: PrRef | number,
  provider: VcsProvider,
  opts: PreparePrOptions = {},
): Promise<PreparedPrInput> {
  const prRef = typeof ref === "number" ? { repo: await baseRepo(repo), number: ref } : ref;
  await assertBaseRepo(repo, prRef.repo);
  const info = await provider.prInfo(prRef);
  await assertBaseRepo(repo, info.repo);
  const root = await mkdtemp(join(tmpdir(), "revu-pr-"));
  const cwd = join(root, basename(repo) || "repo");
  let ok = false;
  try {
    await provider.checkoutWorktree(info, cwd, repo);
    const head = await git(cwd, ["rev-parse", "--verify", "HEAD"]);
    if (head.toLowerCase() !== info.head_sha.toLowerCase())
      throw new Error(`PR checkout HEAD mismatch: expected ${info.head_sha}, got ${head}`);
    await ensureBaseCommit(cwd, info.base_sha, info.base_ref, opts.fetchTimeoutMs ?? FETCH_TIMEOUT_MS);
    await assertCommit(cwd, info.head_sha);
    const baseSha = await mergeBase(cwd, info.base_sha, info.head_sha);
    const changed = await changedFiles(cwd, [baseSha, info.head_sha]);
    const prepared = await preparedChanges(cwd, [baseSha, info.head_sha]);
    const fullDiff = await git(
      cwd,
      ["diff", "--no-ext-diff", "--find-renames", baseSha, info.head_sha],
      undefined,
      false,
    );
    const fullHunks = parseUnifiedDiff(fullDiff);
    const paths = new Set(changed);
    const headTree = await resolveGitCommitTree(cwd, info.head_sha);
    const headBlobs = await currentBlobs(cwd, headTree, paths);
    let selection = await chooseScope(cwd, baseSha, info.head_sha, headTree, headBlobs, opts);
    let scoped = await scopedHunks(cwd, fullHunks, info.head_sha, headBlobs, selection);
    if (selection.kind !== "full") {
      const reason = opts.fresh
        ? "re-review requested with --fresh"
        : isStrongerProfile(opts.requestedProfile, opts.reviewedProfile)
          ? `profile ${opts.requestedProfile} stronger than last reviewed ${opts.reviewedProfile}`
          : undefined;
      if (
        reason &&
        (
          await selectReviewInput(
            {
              repo,
              cwd,
              mode: "pr",
              base_sha: baseSha,
              head_sha: info.head_sha,
              changed_files: changed,
              hunks: scoped.hunks,
            },
            opts.selectionOptions,
          )
        ).input.hunks.length === 0
      ) {
        selection = { kind: "full", reason };
        scoped = { hunks: fullHunks };
      }
    }
    const { hunks: reviewHunks, deltaHunks, unverifiableFiles, scopedFiles } = scoped;
    ok = true;
    return withCleanup(
      {
        repo,
        cwd,
        mode: "pr",
        pr: info.number,
        base_sha: baseSha,
        head_sha: info.head_sha,
        changed_files: changed,
        hunks: reviewHunks,
        full_hunk_spans: new Map(
          [
            ...Map.groupBy(
              fullHunks.filter((hunk) => hunk.new_lines > 0),
              (hunk) => hunk.file,
            ),
          ].map(([file, hunks]) => [
            file,
            hunks.map((hunk) => ({
              start: hunk.new_start,
              end: hunk.new_start + hunk.new_lines - 1,
            })),
          ]),
        ),
        ...(scopedFiles ? { scoped_files: scopedFiles } : {}),
        ...(deltaHunks ? { delta_hunks: deltaHunks } : {}),
        ...(unverifiableFiles ? { delta_unverifiable_files: unverifiableFiles } : {}),
      },
      root,
      selection,
      fullAddedLines(fullHunks),
      info.base_sha,
      headTree,
      headBlobs,
      prepared,
      baseTreeReader(cwd, baseSha),
    );
  } finally {
    if (!ok) await cleanupAfterFailure(repo, cwd, root);
  }
}
function withCleanup(
  input: ReviewInput & Pick<PreparedPrInput, "scoped_files" | "full_hunk_spans">,
  root: string,
  selection: ScopeSelection,
  full_added_lines: Map<string, number[]>,
  target_base_sha: string,
  head_tree_oid: string | null,
  head_blobs: Map<string, string> | null,
  prepared_changes: NonNullable<PreparedReviewInput["prepared_changes"]>,
  base_tree_reader: NonNullable<PreparedReviewInput["base_tree_reader"]>,
): PreparedPrInput {
  return {
    ...input,
    scope: selection.kind === "full" ? "full" : "incremental",
    scope_reason: selection.reason,
    full_added_lines,
    target_base_sha,
    head_tree_oid,
    head_blobs,
    prepared_changes,
    base_tree_reader,
    cleanup: () => cleanupWorktree(input.repo, input.cwd, root),
  };
}
type ScopeSelection =
  | { kind: "full"; reason: string }
  | { kind: "ref"; base: string; reason: string }
  | { kind: "files"; files: ReadonlySet<string>; blobs?: ReadonlyMap<string, string>; reason: string };
async function chooseScope(
  cwd: string,
  currentBase: string,
  head: string,
  headTree: string | null,
  headBlobs: Map<string, string> | null,
  opts: PreparePrOptions,
): Promise<ScopeSelection> {
  if (opts.full) return { kind: "full", reason: "full requested" };
  if (!opts.incrementalFrom) return { kind: "full", reason: "no prior head" };
  if (headTree && opts.reviewedTreeOid?.toLowerCase() === headTree.toLowerCase())
    return { kind: "files", files: new Set(), reason: "unchanged rewrite" };
  try {
    if (await gitObjectExists(cwd, opts.incrementalFrom))
      return {
        kind: "ref",
        base: opts.incrementalFrom,
        reason:
          !opts.reviewedBaseSha || opts.reviewedBaseSha.toLowerCase() !== currentBase.toLowerCase()
            ? "tree diff, history rewritten"
            : "prior head available",
      };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    return { kind: "full", reason: "prior head unverifiable" };
  }
  if (!opts.reviewedBaseSha || opts.reviewedBaseSha.toLowerCase() !== currentBase.toLowerCase())
    return { kind: "full", reason: "reviewed merge base unavailable, prior head missing" };
  const prior = validBlobMap(opts.reviewedBlobs);
  if (!prior || !headBlobs) return { kind: "full", reason: "reviewed blob evidence unavailable" };
  const files = new Set<string>();
  for (const path of new Set([...prior.keys(), ...headBlobs.keys()]))
    if (prior.get(path) !== headBlobs.get(path)) files.add(path);
  return { kind: "files", files, blobs: prior, reason: "prior head unavailable; compared blobs" };
}
async function scopedHunks(
  cwd: string,
  fullHunks: DiffHunk[],
  head: string,
  headBlobs: ReadonlyMap<string, string> | null,
  selection: ScopeSelection,
): Promise<{
  hunks: DiffHunk[];
  deltaHunks?: DiffHunk[];
  unverifiableFiles?: ReadonlySet<string>;
  scopedFiles?: string[];
}> {
  if (selection.kind === "full") return { hunks: fullHunks };
  if (selection.kind === "files") {
    const hunks = fullHunks.filter((hunk) => selection.files.has(hunk.file));
    if (!selection.blobs || !headBlobs)
      return { hunks, deltaHunks: [], unverifiableFiles: selection.files, scopedFiles: [...selection.files] };
    const delta = await blobDeltaHunks(cwd, selection.files, selection.blobs, headBlobs);
    return {
      hunks,
      deltaHunks: delta.hunks,
      scopedFiles: [...selection.files],
      ...(delta.unverifiable.size ? { unverifiableFiles: delta.unverifiable } : {}),
    };
  }
  const diff = await git(
    cwd,
    ["diff", "--no-ext-diff", "--find-renames", selection.base, head],
    undefined,
    false,
  );
  const deltaHunks = parseUnifiedDiff(diff);
  return {
    hunks: filterFullHunksByIncrementalAddedLines(fullHunks, deltaHunks),
    deltaHunks,
    scopedFiles: await changedFiles(cwd, [selection.base, head]),
  };
}

async function blobDeltaHunks(
  cwd: string,
  files: ReadonlySet<string>,
  reviewed: ReadonlyMap<string, string>,
  current: ReadonlyMap<string, string>,
) {
  const hunks: DiffHunk[] = [];
  const unverifiable = new Set<string>();
  const root = await mkdtemp(join(tmpdir(), "revu-blob-delta-"));
  try {
    for (const file of files) {
      const oldOid = reviewed.get(file);
      const newOid = current.get(file);
      if (!oldOid || !newOid) {
        unverifiable.add(file);
        continue;
      }
      try {
        const [oldText, newText] = await Promise.all([
          git(cwd, ["show", oldOid], undefined, false),
          git(cwd, ["show", newOid], undefined, false),
        ]);
        const oldPath = join(root, "old");
        const newPath = join(root, "new");
        await Promise.all([writeFile(oldPath, oldText), writeFile(newPath, newText)]);
        const proc = Bun.spawn(
          [
            "git",
            "diff",
            "--no-index",
            "--no-ext-diff",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "--",
            oldPath,
            newPath,
          ],
          { cwd, stdout: "pipe", stderr: "pipe" },
        );
        const [diff, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
        if (code !== 0 && code !== 1) throw new Error("blob diff failed");
        hunks.push(...parseUnifiedDiff(diff).map((hunk) => ({ ...hunk, file })));
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") throw error;
        unverifiable.add(file);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  return { hunks, unverifiable };
}
async function currentBlobs(
  cwd: string,
  tree: string | null,
  paths: ReadonlySet<string>,
): Promise<Map<string, string> | null> {
  if (!tree) return null;
  return listGitTreeBlobs(cwd, tree, paths);
}
function validBlobMap(value: unknown): ReadonlyMap<string, string> | null {
  if (!(value instanceof Map)) return null;
  for (const [path, oid] of value) {
    if (
      typeof path !== "string" ||
      typeof oid !== "string" ||
      !safePath(path) ||
      !/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(oid)
    )
      return null;
  }
  return value;
}
function safePath(path: string): boolean {
  return (
    !path.startsWith("/") &&
    !path.includes("\\") &&
    !path.split("/").some((part) => !part || part === "." || part === "..")
  );
}
function filterFullHunksByIncrementalAddedLines(
  fullHunks: ReturnType<typeof parseUnifiedDiff>,
  incrementalHunks: ReturnType<typeof parseUnifiedDiff>,
) {
  const added = fullAddedLines(incrementalHunks);
  return fullHunks.filter((hunk) => hunk.added_lines.some((line) => added.get(hunk.file)?.includes(line)));
}
function fullAddedLines(hunks: ReturnType<typeof parseUnifiedDiff>): Map<string, number[]> {
  const lines = new Map<string, number[]>();
  for (const hunk of hunks) {
    const list = lines.get(hunk.file) ?? [];
    list.push(...hunk.added_lines);
    lines.set(hunk.file, list);
  }
  return new Map(
    [...lines.entries()].map(([file, nums]) => [file, [...new Set(nums)].sort((a, b) => a - b)]),
  );
}
async function baseRepo(repo: string): Promise<string> {
  return parseGithubOrigin(await git(repo, ["config", "--get", "remote.origin.url"]));
}
async function assertBaseRepo(repo: string, expected: string): Promise<void> {
  const actual = await baseRepo(repo);
  if (actual !== expected.toLowerCase())
    throw new Error(`local repo origin ${actual} does not match PR base ${expected}`);
}
async function ensureBaseCommit(cwd: string, oid: string, ref: string, timeoutMs: number): Promise<void> {
  if (await hasCommit(cwd, oid)) return;
  await git(cwd, ["fetch", "--no-tags", "--quiet", "origin", oid], undefined, true, timeoutMs).catch(
    async () => {
      await git(cwd, ["fetch", "--no-tags", "--quiet", "origin", safeRef(ref)], undefined, true, timeoutMs);
    },
  );
  if (!(await hasCommit(cwd, oid))) throw new Error(`PR checkout is missing required base commit ${oid}`);
}
async function assertCommit(cwd: string, oid: string): Promise<void> {
  if (!(await hasCommit(cwd, oid))) throw new Error(`PR checkout is missing required commit ${oid}`);
}
async function hasCommit(cwd: string, oid: string): Promise<boolean> {
  return git(cwd, ["cat-file", "-e", `${oid}^{commit}`]).then(
    () => true,
    () => false,
  );
}
function safeRef(ref: string): string {
  if (!/^[A-Za-z0-9._/-]+$/.test(ref) || ref.startsWith("-") || ref.includes(".."))
    throw new Error(`unsafe PR base ref: ${ref}`);
  return ref;
}
