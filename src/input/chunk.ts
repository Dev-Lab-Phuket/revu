import { createHash } from "node:crypto";
import { dirname, relative } from "node:path";
import type { DiffHunk, MatchedRule, RecordedInputSnapshot, ReviewInput } from "../types.ts";
import { type Declaration, parseDeclarations } from "./declarations.ts";
import { type ReviewedSource, type ReviewedSources, validatesReviewedSource } from "./reviewed-source.ts";
import { type FileClassification, classifyFile } from "./selection.ts";

export const RECORDED_RUN_INPUT_VERSION = 2;
export const MAX_RECORDED_RUN_INPUT_BYTES = 8 * 1024 * 1024;
const DECLARATION_GROUP_LINES = 300;
export interface ChunkLimits {
  maxFiles: number;
  maxDiffLines: number;
}
export interface LineRange {
  start: number;
  end: number;
}
export interface SourceSlice extends LineRange {
  file: string;
  text: string;
}
export interface DeclarationRef extends SourceSlice {
  id: string;
  kind: Declaration["kind"];
  name: string;
  exported: boolean;
  signature: string;
}
export interface ExportRef {
  id: string;
  name: string;
  kind: Declaration["kind"];
  line: number;
  signature: string;
  declaration_id?: string;
}
export interface CallerContext {
  status: "ok" | "partial" | "unavailable";
  callers: { export_name: string; file: string; line: number; text: string }[];
}
export interface CallerEvidence {
  status: CallerContext["status"];
  symbols: {
    file: string;
    symbol: string;
    sites: { file: string; line: number; excerpt: string }[];
    truncated: boolean;
    missing: boolean;
    note?: string;
  }[];
}
export type ChunkFallback = {
  file: string;
  reason:
    | "snapshot-unavailable"
    | "snapshot-mismatch"
    | "oversized"
    | "unsafe"
    | "unsupported"
    | "no-declarations"
    | "oversized-declaration";
};
export type ChunkWork =
  | { kind: "ordinary"; semantic_id: string; fallback?: ChunkFallback }
  | {
      kind: "body";
      semantic_id: string;
      file: string;
      file_end: number;
      declarations: DeclarationRef[];
      ranges: LineRange[];
      owned_added: LineRange[];
      header: SourceSlice;
    }
  | {
      kind: "file-level";
      semantic_id: string;
      file: string;
      file_end: number;
      exports: ExportRef[];
      callers: CallerContext;
    };
export interface ReviewChunk extends ReviewInput {
  chunk: {
    id: string;
    index: number;
    total: number;
    files: string[];
    other_files: { path: string; hunks: number }[];
    classification?: FileClassification | "mixed";
    classification_mix?: FileClassification[];
    gate_treatment?: "full" | "light" | "skip";
  };
  work?: ChunkWork;
  /** Optional untrusted caller candidates, rendered only after stable prompt boundary. */
  caller_evidence?: CallerEvidence;
}

/** Frozen inline legacy format. Do not add v2 recorded work to this shape. */
export interface ChunkRerunManifest {
  version: 2;
  source: Pick<
    ReviewInput,
    "repo" | "mode" | "pr" | "base_sha" | "head_sha" | "changed_files" | "hunks" | "author_instructions"
  > & { snapshot: string; digest: string };
  chunk: ReviewChunk["chunk"];
  rerun: { profile: "deep"; post: false };
}
export interface RecordedChunkSource {
  mode: ReviewInput["mode"];
  pr?: number;
  base_sha: string;
  head_sha: string;
  target_base_sha?: string;
  changed_files: string[];
  hunks: DiffHunk[];
  author_instructions?: string;
}
type RecordedChunkV1 = { source: RecordedChunkSource; chunk: ReviewChunk["chunk"] };
type RecordedChunkV2 = RecordedChunkV1 & { work: ChunkWork };
export interface RecordedRunInputV1 {
  version: 1;
  repo: string;
  source_snapshot?: RecordedInputSnapshot;
  chunks: RecordedChunkV1[];
}
export interface RecordedRunInputV2 {
  version: typeof RECORDED_RUN_INPUT_VERSION;
  repo: string;
  source_snapshot?: RecordedInputSnapshot;
  chunks: RecordedChunkV2[];
}
export type RecordedRunInput = RecordedRunInputV1 | RecordedRunInputV2;
export interface ChunkRerunManifestV3 {
  version: 3;
  input_ref: string;
  chunk_id: string;
  digest: string;
}
export type ChunkRerunUnavailableReason =
  | "not-recorded"
  | "unsafe-input"
  | "too-large"
  | "capture-failed"
  | "storage-unavailable";
export type ChunkRerunReference = ChunkRerunManifest | ChunkRerunManifestV3;
export type ChunkReconstruction =
  | { available: true; input: ReviewChunk }
  | { available: false; reason: "rerun input unavailable" | "documentation-contract rerun unsupported" };
type Unit = { declarations: Declaration[]; range: LineRange };
type Group = { units: Unit[]; range: LineRange };
type Ownership = { hunks: DiffHunk[]; added: LineRange[] };
export type ProjectedDiffRow = {
  classification: "reportable-added" | "reportable-deletion" | "context-only";
  old_line?: number;
  new_line?: number;
  text: string;
};
type DiffRow = { kind: "added" | "deletion" | "context"; old_line: number; new_line: number; text: string };

function hunkRows(hunk: DiffHunk): DiffRow[] | undefined {
  const lines = hunk.text.replace(/\r\n/g, "\n").split("\n");
  const header = /^@@ -(?<old>\d+)(?:,(?<oldCount>\d+))? \+(?<next>\d+)(?:,(?<newCount>\d+))? @@/.exec(
    lines[0] ?? "",
  );
  if (!header?.groups?.old || !header.groups.next) return undefined;
  const oldStart = Number(header.groups.old);
  const oldCount = Number(header.groups.oldCount ?? "1");
  const newStart = Number(header.groups.next);
  const newCount = Number(header.groups.newCount ?? "1");
  if (![oldStart, oldCount, newStart, newCount].every(Number.isSafeInteger)) return undefined;
  if (hunk.new_start !== newStart || hunk.new_lines !== newCount) return undefined;
  let oldLine = oldStart;
  let newLine = newStart;
  const rows: DiffRow[] = [];
  for (const line of lines.slice(1)) {
    if (line === "\\ No newline at end of file") continue;
    if (line.startsWith("+"))
      rows.push({ kind: "added", old_line: oldLine, new_line: newLine++, text: line.slice(1) });
    else if (line.startsWith("-"))
      rows.push({
        kind: "deletion",
        old_line: oldLine++,
        new_line: newCount === 0 ? newStart + 1 : newLine,
        text: line.slice(1),
      });
    else if (line.startsWith(" "))
      rows.push({ kind: "context", old_line: oldLine++, new_line: newLine++, text: line.slice(1) });
    else return undefined;
  }
  return oldLine === oldStart + oldCount && newLine === newStart + newCount ? rows : undefined;
}

/** Projects original rows; fileEnd permits only actual-EOF deletion anchors. */
export function projectOwnedRows(
  hunks: readonly DiffHunk[],
  ranges: readonly LineRange[],
  ownedAdded: readonly LineRange[] = ranges,
  fileEnd?: number,
): ProjectedDiffRow[] {
  if (
    fileEnd !== undefined &&
    (!positive(fileEnd) || ranges.some((range) => !isRange(range) || range.end > fileEnd))
  )
    return [];
  const owns = (line: number) => ranges.some((range) => line >= range.start && line <= range.end);
  const eligible = (line: number) => ownedAdded.some((range) => line >= range.start && line <= range.end);
  const out: ProjectedDiffRow[] = [];
  for (const hunk of hunks) {
    const rows = hunkRows(hunk);
    if (
      !rows ||
      (fileEnd !== undefined && rows.some((row) => row.kind !== "deletion" && row.new_line > fileEnd))
    )
      continue;
    const finalOwner = fileEnd !== undefined && ranges.some((range) => range.end === fileEnd);
    for (const row of rows) {
      const terminalDeletion = finalOwner && row.kind === "deletion" && row.new_line === fileEnd + 1;
      if (!owns(row.new_line) && !terminalDeletion) continue;
      out.push({
        classification:
          row.kind === "deletion"
            ? "reportable-deletion"
            : row.kind === "added" && eligible(row.new_line)
              ? "reportable-added"
              : "context-only",
        old_line: row.old_line,
        new_line: row.new_line,
        text: row.text,
      });
    }
  }
  return out;
}

/** True only when every new-side coordinate in a finding span is reportable. */
export function isReportableSpan(rows: readonly ProjectedDiffRow[], start: number, end = start): boolean {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) return false;
  const reportable = new Set(
    rows.filter((row) => row.classification !== "context-only").map((row) => row.new_line),
  );
  for (let line = start; line <= end; line++) if (!reportable.has(line)) return false;
  return true;
}

export function chunkReviewInput(
  input: ReviewInput,
  rules: Map<string, MatchedRule[]>,
  limits: ChunkLimits,
  sources?: ReviewedSources,
  treatments?: ReadonlyMap<string, "full" | "light" | "skip">,
  hunkTreatments?: ReadonlyMap<DiffHunk, "full" | "light" | "skip">,
): ReviewChunk[] {
  if (treatments || hunkTreatments) {
    const hunklessFiles = input.changed_files.filter(
      (file) => !input.hunks.some((hunk) => hunk.file === file),
    );
    const explicit = hunklessFiles.map((file) => treatments?.get(file));
    const hunklessTreatment =
      explicit[0] && explicit.every((treatment) => treatment === explicit[0]) ? explicit[0] : "full";
    const hunkless = hunklessFiles.length
      ? chunkReviewInput({ ...input, changed_files: hunklessFiles, hunks: [] }, rules, limits, sources).map(
          (chunk) => ({ ...chunk, chunk: { ...chunk.chunk, gate_treatment: hunklessTreatment } }),
        )
      : [];
    const groups = ["full", "light", "skip"] as const;
    return numberChunks([
      ...groups.flatMap((treatment) => {
        const hunks = input.hunks.filter(
          (hunk) => treatmentFor(hunk, treatments, hunkTreatments) === treatment,
        );
        const files = [...new Set(hunks.map((hunk) => hunk.file))];
        if (!files.length) return [];
        return chunkReviewInput({ ...input, changed_files: files, hunks }, rules, limits, sources).map(
          (chunk) => ({
            ...chunk,
            chunk: { ...chunk.chunk, gate_treatment: treatment },
          }),
        );
      }),
      ...hunkless,
    ]);
  }
  // Hunkless binary, mode-only, pure-rename, and empty changes stay global but have no reportable rows; per-chunk skip/cache needs a separate contract.
  const files = input.hunks.length
    ? input.changed_files.filter((file) => input.hunks.some((hunk) => hunk.file === file)).sort()
    : input.changed_files.slice().sort();
  if (!files.length) return [];

  function treatmentFor(
    hunk: DiffHunk,
    treatments: ReadonlyMap<string, "full" | "light" | "skip"> | undefined,
    hunkTreatments: ReadonlyMap<DiffHunk, "full" | "light" | "skip"> | undefined,
  ): "full" | "light" | "skip" {
    const fileTreatment = treatments?.get(hunk.file);
    const hunkTreatment = hunkTreatments?.get(hunk);
    return fileTreatment === "full" || hunkTreatment === "full"
      ? "full"
      : (hunkTreatment ?? fileTreatment ?? "full");
  }
  const counts = countHunks(input.hunks);
  const eligible = files.filter((file) => distinctAdded(input.hunks, file).size > 400);
  if (eligible.length) {
    const special = eligible.flatMap((file) =>
      declarationChunksForSource(input, file, sources?.get(file), counts),
    );
    const remaining = files.filter((file) => !eligible.includes(file));
    if (remaining.length)
      special.push(
        ...ordinaryChunks(
          {
            ...input,
            changed_files: remaining,
            hunks: input.hunks.filter((hunk) => remaining.includes(hunk.file)),
          },
          rules,
          limits,
          counts,
        ),
      );
    return numberChunks(special);
  }
  return numberChunks(ordinaryChunks({ ...input, changed_files: files }, rules, limits, counts));
}

function declarationChunksForSource(
  input: ReviewInput,
  file: string,
  source: ReviewedSource | undefined,
  counts: Map<string, number>,
): ReviewChunk[] {
  const hunks = fileHunks(input.hunks, file);
  if (source?.status !== "ok")
    return [
      ordinary(input, hunks, [file], counts, { file, reason: source?.status ?? "snapshot-unavailable" }),
    ];
  if (!validatesReviewedSource(source.text, hunks))
    return [ordinary(input, hunks, [file], counts, { file, reason: "snapshot-mismatch" })];
  const parsed = parseDeclarations(file, source.text);
  if (parsed.status !== "ok")
    return [ordinary(input, hunks, [file], counts, { file, reason: parsed.status })];
  return (
    declarationChunks(input, file, parsed.declarations, source.text, counts) ?? [
      ordinary(input, hunks, [file], counts, { file, reason: "snapshot-mismatch" }),
    ]
  );
}

function declarationChunks(
  input: ReviewInput,
  file: string,
  declarations: Declaration[],
  source: string,
  counts: Map<string, number>,
): ReviewChunk[] | undefined {
  const lines = sourceLines(source);
  const units = partitionUnits(declarations, lines.length);
  if (!units) return undefined;
  if (
    units.some(({ declarations: items }) =>
      items.some((item) => item.end - item.start + 1 > DECLARATION_GROUP_LINES),
    )
  )
    return [
      ordinary(input, fileHunks(input.hunks, file), [file], counts, {
        file,
        reason: "oversized-declaration",
      }),
    ];
  const groups = groupUnits(units);
  const ownership = ownRows(fileHunks(input.hunks, file), groups);
  if (!ownership) return undefined;
  const bodies = groups.flatMap((group, index) => {
    const owned = ownership[index];
    if (!owned?.hunks.length) return [];
    const items = group.units.flatMap((unit) => unit.declarations);
    const id = framed("body/v1", [file, ...items.map((item) => item.id)]);
    const meta = withMeta(input, owned.hunks, [file], counts, 0, 1);
    return [
      {
        ...meta,
        work: {
          kind: "body" as const,
          semantic_id: id,
          file,
          declarations: items.map((item) => ({
            ...item,
            file,
            text: lines.slice(item.start - 1, item.end).join("\n"),
          })),
          ranges: [group.range],
          file_end: lines.length,
          owned_added: owned.added,
          header: { file, start: 1, end: Math.min(40, lines.length), text: lines.slice(0, 40).join("\n") },
        },
        chunk: { ...meta.chunk, id },
      },
    ];
  });
  if (!bodies.length) return [];
  const id = framed("file/v1", [file]);
  const meta = withMeta(input, fileHunks(input.hunks, file), [file], counts, 0, 1);
  return [
    ...bodies,
    {
      ...meta,
      work: {
        kind: "file-level",
        semantic_id: id,
        file,
        file_end: lines.length,
        exports: exportsFor(declarations),
        callers: { status: "unavailable", callers: [] },
      },
      chunk: { ...meta.chunk, id },
    },
  ];
}

function partitionUnits(declarations: Declaration[], lineCount: number): Unit[] | undefined {
  if (
    !declarations.length ||
    declarations.some((item, index) => index > 0 && item.start <= (declarations[index - 1]?.start ?? 0))
  )
    return undefined;
  return declarations.map((item, index) => ({
    declarations: [item],
    range: {
      start: index === 0 ? 1 : item.start,
      end: (declarations[index + 1]?.start ?? lineCount + 1) - 1,
    },
  }));
}

function groupUnits(units: Unit[]): Group[] {
  const groups: Group[] = [];
  let current: Unit[] = [];
  for (const unit of units) {
    const start = current[0]?.range.start ?? unit.range.start;
    if (current.length && unit.range.end - start + 1 > DECLARATION_GROUP_LINES) {
      groups.push({ units: current, range: { start, end: current.at(-1)?.range.end ?? start } });
      current = [];
    }
    current.push(unit);
  }
  if (current.length)
    groups.push({
      units: current,
      range: { start: current[0]?.range.start ?? 1, end: current.at(-1)?.range.end ?? 1 },
    });
  return groups;
}
function ownRows(hunks: DiffHunk[], groups: Group[]): Ownership[] | undefined {
  const owned = groups.map(() => ({ hunks: [] as DiffHunk[], added: [] as LineRange[] }));
  const expected = new Set(hunks.flatMap((hunk) => hunk.added_lines));
  const seen = new Set<number>();
  for (const hunk of hunks) {
    const rows = hunkRows(hunk);
    if (!rows) return undefined;
    const touched = new Set<number>();
    let deletionOwner: number | undefined;
    const finishDeletion = () => {
      if (deletionOwner !== undefined) touched.add(deletionOwner);
      deletionOwner = undefined;
    };
    for (const row of rows) {
      if (row.kind === "added") {
        finishDeletion();
        if (hunk.added_lines.includes(row.new_line)) {
          const owner = groupAt(groups, row.new_line);
          if (owner === undefined || seen.has(row.new_line)) return undefined;
          seen.add(row.new_line);
          touched.add(owner);
          owned[owner]?.added.push({ start: row.new_line, end: row.new_line });
        }
      } else if (row.kind === "deletion") {
        deletionOwner ??= deletionGroup(groups, row.new_line);
        if (deletionOwner === undefined) return undefined;
      } else finishDeletion();
    }
    finishDeletion();
    for (const index of touched) owned[index]?.hunks.push(hunk);
  }
  if (seen.size !== expected.size || [...expected].some((line) => !seen.has(line))) return undefined;
  return owned.map((item) => ({ ...item, added: collapseRanges(item.added) }));
}

function deletionGroup(groups: Group[], line: number): number | undefined {
  return (
    groupAt(groups, line) ?? (line === (groups.at(-1)?.range.end ?? -1) + 1 ? groups.length - 1 : undefined)
  );
}

function groupAt(groups: Group[], line: number): number | undefined {
  const index = groups.findIndex((group) => line >= group.range.start && line <= group.range.end);
  return index < 0 ? undefined : index;
}

function collapseRanges(ranges: LineRange[]): LineRange[] {
  return ranges
    .sort((a, b) => a.start - b.start)
    .reduce<LineRange[]>((result, range) => {
      const last = result.at(-1);
      if (last && last.end + 1 === range.start) last.end = range.end;
      else result.push({ ...range });
      return result;
    }, []);
}

function exportsFor(declarations: Declaration[]): ExportRef[] {
  return declarations
    .filter((item) => item.exported)
    .map((item) => ({
      id: item.id,
      name: item.name,
      kind: item.kind,
      line: item.start,
      signature: item.signature,
      declaration_id: item.id,
    }));
}

function ordinaryChunks(
  input: ReviewInput,
  rules: Map<string, MatchedRule[]>,
  limits: ChunkLimits,
  counts: Map<string, number>,
): ReviewChunk[] {
  const files = input.changed_files.slice().sort();
  const partitions = [
    files.filter((file) => ["source", "test"].includes(classifyFile(file))),
    files.filter((file) => !["source", "test"].includes(classifyFile(file))),
  ].filter((partition) => partition.length > 0);
  // Partition before the passthrough shortcut as well as path/size packing.
  if (partitions.length > 1)
    return partitions.flatMap((partition) =>
      ordinaryChunks(
        {
          ...input,
          changed_files: partition,
          hunks: input.hunks.filter((hunk) => partition.includes(hunk.file)),
        },
        rules,
        limits,
        counts,
      ),
    );
  const totalLines = input.hunks.reduce((sum, hunk) => sum + diffLines(hunk), 0);
  if (files.length <= limits.maxFiles && totalLines <= maxLines(files, limits))
    return [ordinary(input, input.hunks, files, counts)];
  const groups = files
    .map((file) => ({
      key: groupKey(input.cwd, file, rules.get(file) ?? []),
      file,
      lines: fileLines(input.hunks, file),
    }))
    .sort((a, b) => a.key.localeCompare(b.key) || a.file.localeCompare(b.file));
  const chunks: string[][] = [];
  let current: string[] = [];
  let currentLines = 0;
  for (const item of groups) {
    const next = [...current, item.file];
    const oversize = item.lines > maxLines([item.file], limits);
    const full = current.length >= limits.maxFiles || currentLines + item.lines > maxLines(next, limits);
    if (current.length && (full || oversize)) {
      chunks.push(current);
      current = [];
      currentLines = 0;
    }
    if (oversize) chunks.push([item.file]);
    else {
      current.push(item.file);
      currentLines += item.lines;
    }
  }
  if (current.length) chunks.push(current);
  return chunks.map((chunkFiles) =>
    ordinary(
      input,
      input.hunks.filter((hunk) => chunkFiles.includes(hunk.file)),
      chunkFiles.slice().sort(),
      counts,
    ),
  );
}

function ordinary(
  input: ReviewInput,
  hunks: DiffHunk[],
  files: string[],
  counts: Map<string, number>,
  fallback?: ChunkFallback,
): ReviewChunk {
  const id = ordinaryId(files, hunks);
  const base = withMeta(input, hunks, files, counts, 0, 1);
  return {
    ...base,
    chunk: { ...base.chunk, id },
    work: { kind: "ordinary", semantic_id: id, ...(fallback ? { fallback } : {}) },
  };
}

function ordinaryId(files: string[], hunks: DiffHunk[]): string {
  return framed("ordinary/v1", [
    ...files
      .slice()
      .sort()
      .map((file) => JSON.stringify(["file", file])),
    ...hunks
      .map((hunk) =>
        JSON.stringify([
          "hunk",
          hunk.file,
          hunk.text.replace(/\r\n/g, "\n").replace(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/, "@@ -# +# @@"),
        ]),
      )
      .sort(),
  ]);
}

function numberChunks(chunks: ReviewChunk[]): ReviewChunk[] {
  return chunks.map((chunk, index) => ({ ...chunk, chunk: { ...chunk.chunk, index, total: chunks.length } }));
}

function sourceLines(source: string): string[] {
  const lines = source.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}
function framed(version: string, values: string[]): string {
  return createHash("sha256")
    .update(JSON.stringify([version, ...values]))
    .digest("hex");
}
function distinctAdded(hunks: DiffHunk[], file: string): Set<number> {
  return new Set(fileHunks(hunks, file).flatMap((hunk) => hunk.added_lines));
}
function fileHunks(hunks: DiffHunk[], file: string): DiffHunk[] {
  return hunks.filter((hunk) => hunk.file === file);
}

export function chunkRules(
  rules: Map<string, MatchedRule[]>,
  chunk: ReviewChunk,
): Map<string, MatchedRule[]> {
  const files = new Set(chunk.chunk.files);
  return new Map(
    [...rules.entries()].filter(([file]) => files.has(file)).sort(([a], [b]) => a.localeCompare(b)),
  );
}

export function chunkRerunManifest(chunk: ReviewChunk): ChunkRerunManifest {
  if (chunk.work?.kind && chunk.work.kind !== "ordinary")
    throw new Error("inline rerun manifests support ordinary chunks only");
  const manifest: ChunkRerunManifest = {
    version: 2,
    source: {
      repo: chunk.repo,
      mode: chunk.mode,
      ...(chunk.pr === undefined ? {} : { pr: chunk.pr }),
      base_sha: chunk.base_sha,
      head_sha: chunk.head_sha,
      changed_files: chunk.changed_files,
      hunks: chunk.hunks,
      ...(chunk.author_instructions === undefined ? {} : { author_instructions: chunk.author_instructions }),
      snapshot: snapshot(chunk),
      digest: "",
    },
    chunk: wireChunk(chunk.chunk),
    rerun: { profile: "deep", post: false },
  };
  manifest.source.digest = manifestDigest(manifest);
  return manifest;
}

export function reconstructChunk(manifest: ChunkRerunManifest | undefined, cwd: string): ChunkReconstruction {
  if (
    manifest?.version !== 2 ||
    !manifest.chunk.id ||
    !manifest.source.hunks ||
    !manifest.source.snapshot ||
    !manifest.source.digest ||
    manifest.source.digest !== manifestDigest(manifest)
  )
    return unavailable();
  const { snapshot: _snapshot, digest: _digest, ...source } = manifest.source;
  return {
    available: true,
    input: {
      ...source,
      cwd,
      chunk: runtimeChunk(manifest.chunk),
      work: { kind: "ordinary", semantic_id: manifest.chunk.id },
    },
  };
}

export function recordedChunkSource(chunk: ReviewChunk): RecordedChunkSource {
  return {
    mode: chunk.mode,
    ...(chunk.pr === undefined ? {} : { pr: chunk.pr }),
    base_sha: chunk.base_sha,
    head_sha: chunk.head_sha,
    ...(typeof (chunk as ReviewChunk & { target_base_sha?: unknown }).target_base_sha === "string"
      ? { target_base_sha: (chunk as ReviewChunk & { target_base_sha: string }).target_base_sha }
      : {}),
    changed_files: chunk.changed_files,
    hunks: chunk.hunks,
    ...(chunk.author_instructions === undefined ? {} : { author_instructions: chunk.author_instructions }),
  };
}

export function buildRecordedRunInput(chunks: ReviewChunk[]): RecordedRunInputV2 {
  const [first] = chunks;
  if (!first) throw new Error("cannot record empty chunks");
  if (!chunks.every((chunk) => chunk.repo === first.repo && chunk.source_snapshot === first.source_snapshot))
    throw new Error("recorded chunks must share repository and snapshot");
  const input: RecordedRunInputV2 = {
    version: RECORDED_RUN_INPUT_VERSION,
    repo: first.repo,
    ...(first.source_snapshot === undefined ? {} : { source_snapshot: first.source_snapshot }),
    chunks: chunks.map((chunk) => ({
      source: recordedChunkSource(chunk),
      chunk: wireChunk(chunk.chunk),
      work: chunk.work ?? { kind: "ordinary", semantic_id: chunk.chunk.id },
    })),
  };
  if (!isRecordedRunInput(input)) throw new Error("unsafe recorded rerun input");
  return input;
}

export function serializeRecordedRunInput(input: RecordedRunInput): string {
  if (!isRecordedRunInput(input)) throw new Error("unsafe recorded rerun input");
  const serialized = JSON.stringify(input);
  if (Buffer.byteLength(serialized) > MAX_RECORDED_RUN_INPUT_BYTES)
    throw new Error("recorded rerun input too large");
  return serialized;
}

export function recordedRunInputDigest(input: RecordedRunInput): string {
  return createHash("sha256").update(serializeRecordedRunInput(input)).digest("hex");
}

export function recordedRunInputRef(input: RecordedRunInput): string {
  return recordedRunInputDigest(input);
}

export function chunkRerunManifestV3(input: RecordedRunInput, chunkId: string): ChunkRerunManifestV3 {
  const input_ref = recordedRunInputRef(input);
  if (!input.chunks.some(({ chunk }) => chunk.id === chunkId)) throw new Error("recorded chunk not found");
  return { version: 3, input_ref, chunk_id: chunkId, digest: rerunManifestV3Digest(input_ref, chunkId) };
}

export function rerunManifestV3Digest(input_ref: string, chunk_id: string): string {
  return createHash("sha256")
    .update(JSON.stringify(["revu-rerun/v3", input_ref, chunk_id]))
    .digest("hex");
}

export function reconstructRecordedChunk(
  input: RecordedRunInput | undefined,
  manifest: ChunkRerunManifestV3 | undefined,
  cwd: string,
): ChunkReconstruction {
  if (!input || !manifest || !isRecordedRunInput(input)) return unavailable();
  if (manifest.version !== 3 || manifest.input_ref !== recordedRunInputRef(input)) return unavailable();
  if (manifest.digest !== rerunManifestV3Digest(manifest.input_ref, manifest.chunk_id)) return unavailable();
  // Synthetic contract inventory is retained, but its supporting evidence cannot be replayed as ordinary work.
  if (manifest.chunk_id.startsWith("docs-contract-v1:"))
    return { available: false, reason: "documentation-contract rerun unsupported" };
  const matches = input.chunks.filter(({ chunk }) => chunk.id === manifest.chunk_id);
  const [recorded] = matches;
  if (matches.length !== 1 || !recorded) return unavailable();
  const work: ChunkWork =
    input.version === 1
      ? { kind: "ordinary", semantic_id: recorded.chunk.id }
      : (recorded as RecordedChunkV2).work;
  return {
    available: true,
    input: {
      repo: input.repo,
      cwd,
      ...recorded.source,
      ...(input.source_snapshot === undefined ? {} : { source_snapshot: input.source_snapshot }),
      chunk: runtimeChunk(recorded.chunk),
      work,
    },
  };
}

export function isRecordedRunInput(value: unknown): value is RecordedRunInput {
  if (
    !value ||
    typeof value !== "object" ||
    !hasOnlyKeys(value, ["version", "repo", "source_snapshot", "chunks"])
  )
    return false;
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return false;
  }
  const input = value as Partial<RecordedRunInput>;
  if (Buffer.byteLength(serialized) > MAX_RECORDED_RUN_INPUT_BYTES) return false;
  if (
    (input.version !== 1 && input.version !== 2) ||
    typeof input.repo !== "string" ||
    !input.repo ||
    !Array.isArray(input.chunks)
  )
    return false;
  if (input.source_snapshot !== undefined && !isSourceSnapshot(input.source_snapshot)) return false;
  if (
    !input.chunks.length ||
    new Set(input.chunks.map((recorded) => recorded?.chunk?.id)).size !== input.chunks.length
  )
    return false;
  return input.version === 1 ? input.chunks.every(isRecordedChunkV1) : input.chunks.every(isRecordedChunkV2);
}

function isRecordedChunkV1(value: unknown): value is RecordedChunkV1 {
  return isRecordedChunk(value, false);
}

function isRecordedChunkV2(value: unknown): value is RecordedChunkV2 {
  if (!isRecordedChunk(value, true)) return false;
  const recorded = value as RecordedChunkV2;
  return isChunkWork(recorded.work, recorded.source, recorded.chunk);
}

function isRecordedChunk(value: unknown, requiresWork: boolean): value is RecordedChunkV1 | RecordedChunkV2 {
  if (!value || typeof value !== "object") return false;
  const recorded = value as Partial<RecordedChunkV2>;
  if (!hasOnlyKeys(recorded, requiresWork ? ["source", "chunk", "work"] : ["source", "chunk"])) return false;
  const { source, chunk } = recorded;
  return (
    isRecordedSource(source) &&
    isChunkMeta(chunk) &&
    chunk.files.every((file) => source.changed_files.includes(file))
  );
}

function isRecordedSource(value: unknown): value is RecordedChunkSource {
  if (!value || typeof value !== "object") return false;
  const source = value as RecordedChunkSource;
  if (
    !hasOnlyKeys(source, [
      "mode",
      "pr",
      "base_sha",
      "head_sha",
      "target_base_sha",
      "changed_files",
      "hunks",
      "author_instructions",
    ])
  )
    return false;
  return (
    ["pr", "branch", "staged"].includes(source.mode) &&
    (source.pr === undefined || (Number.isSafeInteger(source.pr) && source.pr > 0)) &&
    typeof source.base_sha === "string" &&
    typeof source.head_sha === "string" &&
    Array.isArray(source.changed_files) &&
    source.changed_files.length > 0 &&
    source.changed_files.every(safeRecordedPath) &&
    new Set(source.changed_files).size === source.changed_files.length &&
    Array.isArray(source.hunks) &&
    source.hunks.every((hunk) => isRecordedHunk(hunk) && source.changed_files.includes(hunk.file)) &&
    (source.author_instructions === undefined || typeof source.author_instructions === "string") &&
    (source.target_base_sha === undefined || typeof source.target_base_sha === "string")
  );
}

function isChunkWork(
  work: unknown,
  source: RecordedChunkSource,
  chunk: ReviewChunk["chunk"],
): work is ChunkWork {
  if (!work || typeof work !== "object" || (work as ChunkWork).semantic_id !== chunk.id) return false;
  const value = work as ChunkWork;
  if (value.kind === "ordinary")
    return (
      hasOnlyKeys(value, ["kind", "semantic_id", "fallback"]) &&
      (value.fallback === undefined || isFallback(value.fallback, source))
    );
  if (value.kind === "body") return isBodyWork(value, source, chunk);
  if (value.kind === "file-level") return isFileWork(value, source, chunk);
  return false;
}

function isBodyWork(
  work: Extract<ChunkWork, { kind: "body" }>,
  source: RecordedChunkSource,
  chunk: ReviewChunk["chunk"],
): boolean {
  if (
    !hasOnlyKeys(work, [
      "kind",
      "semantic_id",
      "file",
      "file_end",
      "declarations",
      "ranges",
      "owned_added",
      "header",
    ])
  )
    return false;
  if (
    !safeRecordedPath(work.file) ||
    !positive(work.file_end) ||
    !chunk.files.includes(work.file) ||
    !source.changed_files.includes(work.file)
  )
    return false;
  if (!isRanges(work.ranges) || work.ranges.some((range) => range.end > work.file_end)) return false;
  if (!isSlice(work.header, work.file) || work.header.end > work.file_end) return false;
  if (
    !Array.isArray(work.declarations) ||
    !work.declarations.length ||
    new Set(work.declarations.map((item) => item?.id)).size !== work.declarations.length
  )
    return false;
  if (!work.declarations.every((item) => isDeclarationRef(item, work.file, work.ranges))) return false;
  const eligible = new Set(
    source.hunks.filter((hunk) => hunk.file === work.file).flatMap((hunk) => hunk.added_lines),
  );
  return (
    isRanges(work.owned_added, true) &&
    work.owned_added.every((range) => rangeInside(range, work.ranges) && everyLine(range, eligible))
  );
}

function isFileWork(
  work: Extract<ChunkWork, { kind: "file-level" }>,
  source: RecordedChunkSource,
  chunk: ReviewChunk["chunk"],
): boolean {
  if (!hasOnlyKeys(work, ["kind", "semantic_id", "file", "file_end", "exports", "callers"])) return false;
  return (
    safeRecordedPath(work.file) &&
    positive(work.file_end) &&
    chunk.files.includes(work.file) &&
    source.changed_files.includes(work.file) &&
    Array.isArray(work.exports) &&
    new Set(work.exports.map((item) => item?.id)).size === work.exports.length &&
    work.exports.every((item) => isExportRef(item) && item.line <= work.file_end) &&
    !!work.callers &&
    isCallerContext(work.callers, work.exports)
  );
}

function isCallerContext(callers: CallerContext, exports: ExportRef[]): boolean {
  return (
    ["ok", "partial", "unavailable"].includes(callers.status) &&
    Array.isArray(callers.callers) &&
    callers.callers.length <= 40 &&
    callers.callers.every(
      (caller) =>
        typeof caller.export_name === "string" &&
        exports.some((item) => item.name === caller.export_name) &&
        safeRecordedPath(caller.file) &&
        positive(caller.line) &&
        typeof caller.text === "string" &&
        caller.text.length <= 4_001,
    ) &&
    (callers.status !== "unavailable" || callers.callers.length === 0)
  );
}

function isFallback(value: unknown, source: RecordedChunkSource): value is ChunkFallback {
  if (!value || typeof value !== "object" || !hasOnlyKeys(value, ["file", "reason"])) return false;
  const fallback = value as ChunkFallback;
  return (
    safeRecordedPath(fallback.file) &&
    source.changed_files.includes(fallback.file) &&
    [
      "snapshot-unavailable",
      "snapshot-mismatch",
      "oversized",
      "unsafe",
      "unsupported",
      "no-declarations",
      "oversized-declaration",
    ].includes(fallback.reason)
  );
}

function isDeclarationRef(value: unknown, file: string, ranges: LineRange[]): value is DeclarationRef {
  if (
    !value ||
    typeof value !== "object" ||
    !hasOnlyKeys(value, ["id", "kind", "name", "exported", "signature", "file", "start", "end", "text"])
  )
    return false;
  const declaration = value as DeclarationRef;
  return (
    typeof declaration.id === "string" &&
    !!declaration.id &&
    typeof declaration.name === "string" &&
    !!declaration.name &&
    typeof declaration.exported === "boolean" &&
    typeof declaration.signature === "string" &&
    !!declaration.signature &&
    ["function", "class", "interface", "type", "enum", "variable", "import"].includes(declaration.kind) &&
    isSlice(declaration, file) &&
    rangeInside(declaration, ranges)
  );
}

function isExportRef(value: unknown): value is ExportRef {
  if (
    !value ||
    typeof value !== "object" ||
    !hasOnlyKeys(value, ["id", "name", "kind", "line", "signature", "declaration_id"])
  )
    return false;
  const exported = value as ExportRef;
  return (
    typeof exported.id === "string" &&
    !!exported.id &&
    typeof exported.name === "string" &&
    !!exported.name &&
    ["function", "class", "interface", "type", "enum", "variable", "import"].includes(exported.kind) &&
    positive(exported.line) &&
    typeof exported.signature === "string" &&
    !!exported.signature &&
    (exported.declaration_id === undefined ||
      (typeof exported.declaration_id === "string" && !!exported.declaration_id))
  );
}

function isSlice(value: unknown, file: string): value is SourceSlice {
  if (!value || typeof value !== "object") return false;
  const slice = value as SourceSlice;
  return (
    slice.file === file &&
    typeof slice.text === "string" &&
    positive(slice.start) &&
    positive(slice.end) &&
    slice.start <= slice.end &&
    slice.text.split(/\r?\n/).length === slice.end - slice.start + 1
  );
}

function isRanges(value: unknown, allowEmpty = false): value is LineRange[] {
  return (
    Array.isArray(value) &&
    (allowEmpty || value.length > 0) &&
    value.every(isRange) &&
    value.every((range, index) => index === 0 || (value[index - 1]?.end ?? 0) < range.start)
  );
}

function isRange(value: unknown): value is LineRange {
  if (!value || typeof value !== "object" || !hasOnlyKeys(value, ["start", "end"])) return false;
  const range = value as LineRange;
  return positive(range.start) && positive(range.end) && range.start <= range.end;
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function rangeInside(range: LineRange, containers: LineRange[]): boolean {
  return containers.some((container) => range.start >= container.start && range.end <= container.end);
}

function everyLine(range: LineRange, lines: Set<number>): boolean {
  for (let line = range.start; line <= range.end; line++) if (!lines.has(line)) return false;
  return true;
}

function isSourceSnapshot(value: unknown): value is RecordedInputSnapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as RecordedInputSnapshot;
  if (!hasOnlyKeys(snapshot, ["version", "patch", "entries", "digest"])) return false;
  return (
    snapshot.version === 1 &&
    typeof snapshot.patch === "string" &&
    typeof snapshot.digest === "string" &&
    Array.isArray(snapshot.entries) &&
    snapshot.entries.every(
      (entry) =>
        hasOnlyKeys(entry, ["path", "mode", "oid", "deleted"]) &&
        safeRecordedPath(entry.path) &&
        typeof entry.deleted === "boolean" &&
        (entry.mode === undefined || typeof entry.mode === "string") &&
        (entry.oid === undefined || typeof entry.oid === "string"),
    )
  );
}

function isRecordedHunk(value: unknown): value is DiffHunk {
  if (!value || typeof value !== "object") return false;
  const hunk = value as DiffHunk;
  if (!hasOnlyKeys(hunk, ["file", "text", "new_start", "new_lines", "added_lines"])) return false;
  return (
    safeRecordedPath(hunk.file) &&
    typeof hunk.text === "string" &&
    Number.isSafeInteger(hunk.new_start) &&
    hunk.new_start >= 0 &&
    Number.isSafeInteger(hunk.new_lines) &&
    hunk.new_lines >= 0 &&
    Array.isArray(hunk.added_lines) &&
    hunk.added_lines.every(positive)
  );
}

function isChunkMeta(value: unknown): value is ReviewChunk["chunk"] {
  if (!value || typeof value !== "object") return false;
  const chunk = value as ReviewChunk["chunk"];
  if (!hasOnlyKeys(chunk, ["id", "index", "total", "files", "other_files"])) return false;
  return (
    typeof chunk.id === "string" &&
    !!chunk.id &&
    Number.isSafeInteger(chunk.index) &&
    chunk.index >= 0 &&
    Number.isSafeInteger(chunk.total) &&
    chunk.total > 0 &&
    chunk.index < chunk.total &&
    Array.isArray(chunk.files) &&
    chunk.files.length > 0 &&
    new Set(chunk.files).size === chunk.files.length &&
    chunk.files.every(safeRecordedPath) &&
    Array.isArray(chunk.other_files) &&
    chunk.other_files.every(
      (file) =>
        hasOnlyKeys(file, ["path", "hunks"]) &&
        safeRecordedPath(file.path) &&
        Number.isSafeInteger(file.hunks) &&
        file.hunks >= 0,
    )
  );
}

function safeRecordedPath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path.length > 0 &&
    !path.startsWith("/") &&
    !path.startsWith("\\") &&
    !/^[A-Za-z]:/.test(path) &&
    !path.split(/[\\/]/).includes("..")
  );
}

function unavailable(): ChunkReconstruction {
  return { available: false, reason: "rerun input unavailable" };
}

function hasOnlyKeys(value: unknown, keys: string[]): boolean {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => keys.includes(key))
  );
}

export function snapshot(
  input: Pick<ReviewInput, "base_sha" | "head_sha" | "changed_files" | "hunks">,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        base_sha: input.base_sha,
        head_sha: input.head_sha,
        changed_files: input.changed_files,
        hunks: input.hunks,
      }),
    )
    .digest("hex");
}

export function manifestDigest(manifest: ChunkRerunManifest): string {
  const { digest: _digest, ...source } = manifest.source;
  return createHash("sha256")
    .update(JSON.stringify({ ...manifest, source }))
    .digest("hex");
}

export function findingAttribution(
  finding: { file: string; source: string },
  manifests: ChunkRerunManifest[],
): { chunk_id: string; manifest_digest: string } | undefined {
  if (!new Set(["correctness", "guidelines", "security", "maintainability"]).has(finding.source))
    return undefined;
  const matches = manifests.filter((manifest) => manifest.chunk.files.includes(finding.file));
  const manifest = matches.length === 1 ? matches[0] : undefined;
  return manifest ? { chunk_id: manifest.chunk.id, manifest_digest: manifest.source.digest } : undefined;
}

function withMeta(
  input: ReviewInput,
  hunks: DiffHunk[],
  files: string[],
  hunkCount: Map<string, number>,
  index: number,
  total: number,
): ReviewChunk {
  const fileSet = new Set(files);
  return {
    ...input,
    hunks,
    changed_files: files,
    chunk: {
      id: `chunk-${String(index + 1).padStart(3, "0")}-of-${String(total).padStart(3, "0")}`,
      index,
      total,
      files,
      other_files: [...hunkCount.entries()]
        .filter(([file]) => !fileSet.has(file))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([path, hunks]) => ({ path, hunks })),
      ...classification(files),
    },
  };
}

function countHunks(hunks: DiffHunk[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const hunk of hunks) counts.set(hunk.file, (counts.get(hunk.file) ?? 0) + 1);
  return counts;
}

function fileLines(hunks: DiffHunk[], file: string): number {
  return hunks.filter((hunk) => hunk.file === file).reduce((sum, hunk) => sum + diffLines(hunk), 0);
}

function diffLines(hunk: DiffHunk): number {
  return hunk.text.split(/\r?\n/).length;
}

function wireChunk({
  classification: _classification,
  classification_mix: _mix,
  gate_treatment: _gate_treatment,
  ...chunk
}: ReviewChunk["chunk"]): ReviewChunk["chunk"] {
  return chunk;
}

function runtimeChunk(chunk: ReviewChunk["chunk"]): ReviewChunk["chunk"] {
  return { ...chunk, ...classification(chunk.files) };
}

function maxLines(files: string[], limits: ChunkLimits): number {
  return files.length > 0 && files.every((file) => classifyFile(file) === "test")
    ? limits.maxDiffLines * 2
    : limits.maxDiffLines;
}

export function classification(files: string[]): {
  classification: FileClassification | "mixed";
  classification_mix: FileClassification[];
} {
  const classification_mix = (["source", "test", "docs", "config"] as const).filter((kind) =>
    files.some((file) => classifyFile(file) === kind),
  );
  return {
    classification: classification_mix.length === 1 ? (classification_mix[0] ?? "source") : "mixed",
    classification_mix,
  };
}

function groupKey(cwd: string, file: string, rules: MatchedRule[]): string {
  const source =
    rules
      .map((rule) => normalize(relative(cwd, dirname(rule.source))))
      .filter((dir) => dir === "." || file === dir || file.startsWith(`${dir}/`))
      .sort(
        (a, b) => b.split("/").length - a.split("/").length || b.length - a.length || a.localeCompare(b),
      )[0] ?? "";
  const prefix = source === "." ? "" : source;
  const rest = prefix && file.startsWith(`${prefix}/`) ? file.slice(prefix.length + 1) : file;
  const top = rest.split("/", 1)[0] ?? "";
  return [prefix, top, file].join("\0");
}

function normalize(path: string): string {
  return path.replace(/\\/g, "/");
}
