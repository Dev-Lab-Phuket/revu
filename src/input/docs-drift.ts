import { createHash } from "node:crypto";
import type { Finding } from "../types.ts";
import { type LineRange, type ProjectedDiffRow, type ReviewChunk, projectOwnedRows } from "./chunk.ts";
import { classifyFile } from "./selection.ts";

export const DOCS_DRIFT_SELECTOR_VERSION = "docs-drift-v1";
export const DOCS_DRIFT_LIMITS = {
  probesPerTask: 64,
  bytesPerDocument: 262144,
  bytesPerRun: 1048576,
  deadlineMs: 5000,
  documents: 3,
  sectionsPerDocument: 2,
  sectionBytes: 2048,
  documentBytes: 4096,
  blockBytes: 8192,
} as const;
export type PreparedChange = {
  status: "added" | "modified" | "deleted" | "renamed" | "copied";
  oldPath?: string;
  newPath?: string;
};
export type DocumentationOmission = { documents: number; sections: number; source_bytes: number | "unknown" };
export type DocumentationClaim = {
  id: string;
  base_sha: string;
  path: string;
  start: number;
  end: number;
  text: string;
};
export type DocumentationProjection = {
  selector_version: typeof DOCS_DRIFT_SELECTOR_VERSION;
  base_sha: string;
  claims: DocumentationClaim[];
  omissions: DocumentationOmission;
  digest: string;
  block: string;
};
export type BaseTreeBlob = { kind: "blob"; bytes: Uint8Array; size?: number };
export type BaseTreeReadOutcome =
  | BaseTreeBlob
  | { kind: "missing" }
  | { kind: "failure"; size?: number }
  | { kind: "oversized"; size: number };
export interface BaseTreeReader {
  read(
    path: string,
    options: { maxBytes: number; deadlineMs: number },
  ): Promise<BaseTreeReadOutcome | undefined>;
}
export type DocsTask = {
  file: string;
  owned_added: readonly { start: number; end: number }[];
  classification?: string;
  trivial?: boolean;
};
type Candidate = { path: string; rank: number };
type Section = { start: number; end: number; text: string; heading: string; kind: "preamble" | "heading" };
const generic = new Set(["src", "lib", "app", "apps", "packages", "test", "tests", "index", "mod"]);
const encoder = new TextEncoder();
const size = (v: string) => encoder.encode(v).byteLength;
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
export function normalizeDocsPath(path: string | undefined): string | undefined {
  if (
    !path ||
    path.includes("\\") ||
    path.includes("\0") ||
    path.startsWith("/") ||
    path.split("/").some((x) => !x || x === "." || x === "..")
  )
    return;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(encoder.encode(path)) === path ? path : undefined;
  } catch {
    return;
  }
}
export function preparedDocumentPaths(changes: readonly PreparedChange[]) {
  const out = new Set<string>();
  for (const c of changes) {
    for (const p of [c.oldPath, c.newPath]) {
      const normalized = normalizeDocsPath(p);
      if (normalized) out.add(normalized);
    }
  }
  return out;
}
export function docsCandidates(file: string): Candidate[] {
  const path = normalizeDocsPath(file);
  if (!path) return [];
  const dirs = path.split("/").slice(0, -1);
  return [
    ...new Set([
      ...dirs.map((_, i) =>
        dirs
          .slice(0, dirs.length - i)
          .concat("README.md")
          .join("/"),
      ),
      "README.md",
      "docs/DESIGN.md",
    ]),
  ].map((path, rank) => ({ path, rank }));
}
export const isDocsEligible = (t: DocsTask) =>
  t.classification === "source" && !t.trivial && t.owned_added.length > 0 && !!normalizeDocsPath(t.file);
function add(o: DocumentationOmission, k: "documents" | "sections", n = 1) {
  o[k] = Math.min(1000000, o[k] + n);
}
function addBytes(o: DocumentationOmission, n: number | undefined) {
  o.source_bytes =
    n === undefined || o.source_bytes === "unknown" ? "unknown" : Math.min(1000000, o.source_bytes + n);
}
function decode(v: Uint8Array) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(v).replace(/\r\n/g, "\n");
  } catch {
    return;
  }
}
function sections(text: string): Section[] | undefined {
  const lines = text.split("\n");
  const heads: { line: number; heading: string }[] = [];
  let fence: { char: string; len: number } | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] || "";
    const f = /^ {0,3}((?:~{3,})|(?:\x60{3,}))/.exec(line);
    if (fence) {
      if (new RegExp(`^ {0,3}${fence.char}{${fence.len},}\\s*$`).test(line)) fence = undefined;
      continue;
    }
    if (f) {
      const marker = f[1];
      const char = marker?.[0];
      if (!marker || !char) continue;
      fence = { char, len: marker.length };
      continue;
    }
    const h = /^ {0,3}#{1,6}(?: |$)(.*)$/.exec(line);
    if (h) heads.push({ line: i + 1, heading: h[1] || "" });
  }
  if (fence) return;
  const out: Section[] = [];
  const first = heads[0]?.line || lines.length + 1;
  if (first > 1)
    out.push({
      start: 1,
      end: first - 1,
      text: lines.slice(0, first - 1).join("\n"),
      heading: "",
      kind: "preamble",
    });
  for (let i = 0; i < heads.length; i++) {
    const h = heads[i];
    if (!h) continue;
    const end = (heads[i + 1]?.line || lines.length + 1) - 1;
    out.push({
      start: h.line,
      end,
      text: lines.slice(h.line - 1, end).join("\n"),
      heading: h.heading,
      kind: "heading",
    });
  }
  return out.filter((s) => s.text.length > 0);
}
function terms(file: string) {
  const p = file.split("/");
  const b = p.at(-1) ?? file;
  return [
    file,
    `\u0060${b}\u0060`,
    ...p.filter((x) => x.length >= 3 && !generic.has(x)).map((x) => `\u0060${x}\u0060`),
  ];
}
function matches(s: Section, file: string) {
  const text = `${s.heading}\n${s.text}`.toLowerCase();
  return terms(file).some((t) => text.includes(t.toLowerCase()));
}
export async function projectDocumentationClaims(input: {
  base_sha: string;
  tasks: readonly DocsTask[];
  changes: readonly PreparedChange[];
  reader: BaseTreeReader;
  admittedPaths?: ReadonlySet<string>;
}): Promise<DocumentationProjection> {
  const omissions: DocumentationOmission = { documents: 0, sections: 0, source_bytes: 0 };
  const changed = preparedDocumentPaths(input.changes);
  const tasks = [
    ...new Map(
      input.tasks
        .filter(isDocsEligible)
        .map((task) => [`${task.file}:${JSON.stringify(task.owned_added)}`, task]),
    ).values(),
  ].sort((a, b) => byteCompare(a.file, b.file));
  const candidates = tasks
    .flatMap((task) => docsCandidates(task.file).map((candidate) => ({ ...candidate, task })))
    .sort((a, b) => byteCompare(a.task.file, b.task.file) || a.rank - b.rank || byteCompare(a.path, b.path));
  const paths = new Set(input.admittedPaths);
  if (!input.admittedPaths)
    for (const candidate of candidates)
      if (paths.size < DOCS_DRIFT_LIMITS.probesPerTask || paths.has(candidate.path))
        paths.add(candidate.path);
  const outcomes = new Map<string, BaseTreeReadOutcome | undefined>();
  const texts = new Map<string, string>();
  const nearest = new Set<DocsTask>();
  const documents: { path: string; rank: number; task: DocsTask; text: string }[] = [];
  const omitted = new Set<string>();
  const omitDocument = (path: string, bytes: number | undefined) => {
    if (omitted.has(path)) return;
    omitted.add(path);
    add(omissions, "documents");
    addBytes(omissions, bytes);
  };
  for (const candidate of candidates) {
    const isReadme = candidate.path === "README.md" || candidate.path.endsWith("/README.md");
    const isAncestorReadme = isReadme && candidate.path !== "README.md";
    if (isAncestorReadme && nearest.has(candidate.task)) continue;
    if (!paths.has(candidate.path)) {
      omitDocument(candidate.path, undefined);
      continue;
    }
    let outcome = outcomes.get(candidate.path);
    if (outcome === undefined && !outcomes.has(candidate.path)) {
      outcome = await input.reader.read(candidate.path, {
        maxBytes: DOCS_DRIFT_LIMITS.bytesPerDocument,
        deadlineMs: DOCS_DRIFT_LIMITS.deadlineMs,
      });
      outcomes.set(candidate.path, outcome);
    }
    if (!outcome || outcome.kind === "missing") continue;
    if (isAncestorReadme) nearest.add(candidate.task);
    if (changed.has(candidate.path)) {
      omitDocument(candidate.path, outcome.kind === "blob" ? outcome.bytes.byteLength : outcome.size);
      continue;
    }
    if (outcome.kind !== "blob" || outcome.bytes.byteLength > DOCS_DRIFT_LIMITS.bytesPerDocument) {
      omitDocument(
        candidate.path,
        outcome.kind === "oversized" || outcome.kind === "failure" ? outcome.size : undefined,
      );
      continue;
    }
    let text = texts.get(candidate.path);
    if (text === undefined && !texts.has(candidate.path)) {
      text = decode(outcome.bytes);
      texts.set(candidate.path, text ?? "");
    }
    if (!text) {
      omitDocument(candidate.path, outcome.bytes.byteLength);
      continue;
    }
    documents.push({ ...candidate, text });
  }
  const claims: DocumentationClaim[] = [];
  const docs = new Set<string>();
  const parsed = new Map<string, Section[] | undefined>();
  const ranges = new Set<string>();
  for (const document of documents) {
    let parsedSections = parsed.get(document.path);
    if (parsedSections === undefined && !parsed.has(document.path)) {
      parsedSections = sections(document.text);
      parsed.set(document.path, parsedSections);
    }
    if (!parsedSections) {
      omitDocument(document.path, size(document.text));
      continue;
    }
    const firstHeading = parsedSections.find((section) => section.kind === "heading");
    for (const section of parsedSections
      .filter(
        (section) =>
          matches(section, document.task.file) ||
          (document.path === "README.md" && (section.kind === "preamble" || section === firstHeading)),
      )
      .sort((a, b) => a.start - b.start || byteCompare(a.text, b.text))) {
      const range = `${document.path}:${section.start}:${section.end}`;
      if (ranges.has(range)) continue;
      ranges.add(range);
      const same = claims.filter((claim) => claim.path === document.path);
      if (!docs.has(document.path) && docs.size >= DOCS_DRIFT_LIMITS.documents) {
        omitDocument(document.path, size(document.text));
        continue;
      }
      if (
        same.length >= DOCS_DRIFT_LIMITS.sectionsPerDocument ||
        size(section.text) > DOCS_DRIFT_LIMITS.sectionBytes ||
        same.reduce((total, claim) => total + size(claim.text), 0) + size(section.text) >
          DOCS_DRIFT_LIMITS.documentBytes
      ) {
        add(omissions, "sections");
        addBytes(omissions, size(section.text));
        continue;
      }
      claims.push({
        id: `docs:${hash([DOCS_DRIFT_SELECTOR_VERSION, document.path, section.start, section.end, section.text])}`,
        base_sha: input.base_sha,
        path: document.path,
        start: section.start,
        end: section.end,
        text: section.text,
      });
      docs.add(document.path);
    }
  }
  const kept: DocumentationClaim[] = [];
  for (const claim of claims) {
    const block = renderDocumentationClaims({
      selector_version: DOCS_DRIFT_SELECTOR_VERSION,
      base_sha: input.base_sha,
      claims: kept.concat(claim),
      omissions,
    });
    if (size(block) <= DOCS_DRIFT_LIMITS.blockBytes) kept.push(claim);
    else {
      add(omissions, "sections");
      addBytes(omissions, size(claim.text));
    }
  }
  while (
    kept.length > 0 &&
    size(
      renderDocumentationClaims({
        selector_version: DOCS_DRIFT_SELECTOR_VERSION,
        base_sha: input.base_sha,
        claims: kept,
        omissions,
      }),
    ) > DOCS_DRIFT_LIMITS.blockBytes
  ) {
    const claim = kept.pop();
    if (claim) {
      add(omissions, "sections");
      addBytes(omissions, size(claim.text));
    }
  }
  const projection = {
    selector_version: DOCS_DRIFT_SELECTOR_VERSION as typeof DOCS_DRIFT_SELECTOR_VERSION,
    base_sha: input.base_sha,
    claims: kept,
    omissions,
    digest: hash([DOCS_DRIFT_SELECTOR_VERSION, input.base_sha, kept, omissions]),
  };
  return { ...projection, block: renderDocumentationClaims(projection) };
}

export type ChunkDocumentation = {
  ownedAddedByFile: ReadonlyMap<string, readonly LineRange[]>;
  projection: DocumentationProjection;
};
export type DocumentationByChunk = ReadonlyMap<string, ChunkDocumentation>;
export type DocumentationScope = Pick<ChunkDocumentation, "ownedAddedByFile">;
export type DocumentationSelectionTask = { taskKey: string; files: readonly DocsTask[] };

function byteCompare(left: string, right: string) {
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference) return difference;
  }
  return a.length - b.length;
}
function validRange(range: LineRange) {
  return (
    Number.isSafeInteger(range.start) &&
    Number.isSafeInteger(range.end) &&
    range.start > 0 &&
    range.end >= range.start
  );
}
function compactRanges(lines: readonly number[]) {
  const sorted = [...new Set(lines.filter((line) => Number.isSafeInteger(line) && line > 0))].sort(
    (a, b) => a - b,
  );
  const ranges: LineRange[] = [];
  for (const line of sorted) {
    const previous = ranges.at(-1);
    if (previous && line === previous.end + 1) previous.end = line;
    else ranges.push({ start: line, end: line });
  }
  return ranges;
}
function rowsToRanges(rows: readonly ProjectedDiffRow[]) {
  return compactRanges(
    rows.filter((row) => row.classification === "reportable-added").flatMap((row) => row.new_line ?? []),
  );
}
function whitespaceOnly(rows: readonly ProjectedDiffRow[]) {
  const normalized = (classification: ProjectedDiffRow["classification"]) =>
    rows
      .filter((row) => row.classification === classification)
      .map((row) => row.text)
      .join("\n")
      .replace(/\s/g, "");
  const added = normalized("reportable-added");
  const removed = normalized("reportable-deletion");
  return added === removed;
}
function isSubset(ranges: readonly LineRange[], owners: readonly LineRange[], fileEnd: number) {
  return (
    Number.isSafeInteger(fileEnd) &&
    fileEnd > 0 &&
    ranges.every(
      (range) =>
        validRange(range) &&
        range.end <= fileEnd &&
        owners.some((owner) => validRange(owner) && range.start >= owner.start && range.end <= owner.end),
    )
  );
}

/** Derives canonical added-line ownership without invoking a trivial-change detector. */
export function documentationScope(chunk: ReviewChunk): DocumentationScope {
  const ownership = new Map<string, readonly LineRange[]>();
  const work = chunk.work;
  if (work?.kind === "file-level") return { ownedAddedByFile: ownership };
  if (work?.kind === "body") {
    if (!isSubset(work.owned_added, work.ranges, work.file_end) || classifyFile(work.file) !== "source")
      return { ownedAddedByFile: ownership };
    const rows = projectOwnedRows(
      chunk.hunks.filter((hunk) => hunk.file === work.file),
      work.ranges,
      work.owned_added,
      work.file_end,
    );
    const ranges = rowsToRanges(rows);
    if (ranges.length && !whitespaceOnly(rows)) ownership.set(work.file, ranges);
    return { ownedAddedByFile: ownership };
  }
  const rows: ProjectedDiffRow[] = [];
  for (const file of [...new Set(chunk.chunk.files)].sort(byteCompare)) {
    if (classifyFile(file) !== "source") continue;
    const hunks = chunk.hunks.filter((hunk) => hunk.file === file);
    const added = compactRanges(hunks.flatMap((hunk) => hunk.added_lines));
    const owned = added.length ? projectOwnedRows(hunks, added, added) : [];
    const ranges = rowsToRanges(owned);
    if (ranges.length) ownership.set(file, ranges);
    rows.push(...owned);
  }
  return whitespaceOnly(rows) ? { ownedAddedByFile: new Map() } : { ownedAddedByFile: ownership };
}
function abort(signal: AbortSignal | undefined) {
  signal?.throwIfAborted();
}

/** Selects one bounded projection per task; all base-tree reads share one serial cache. */
export async function selectDocumentationProjections(input: {
  base_sha: string;
  tasks: readonly DocumentationSelectionTask[];
  changes: readonly PreparedChange[];
  reader: BaseTreeReader;
  signal?: AbortSignal;
}): Promise<ReadonlyMap<string, DocumentationProjection>> {
  const tasks = [...input.tasks]
    .map((task) => ({
      ...task,
      files: [...task.files].filter(isDocsEligible).sort((a, b) => byteCompare(a.file, b.file)),
    }))
    .sort(
      (a, b) =>
        byteCompare(a.files[0]?.file ?? "", b.files[0]?.file ?? "") || byteCompare(a.taskKey, b.taskKey),
    );
  const reads = new Map<string, Promise<BaseTreeReadOutcome>>();
  let used = 0;
  const read = (path: string, options: { maxBytes: number; deadlineMs: number }) => {
    const cached = reads.get(path);
    if (cached) return cached;
    const outcome = (async (): Promise<BaseTreeReadOutcome> => {
      abort(input.signal);
      if (used >= DOCS_DRIFT_LIMITS.bytesPerRun) return { kind: "failure" };
      try {
        const result = (await input.reader.read(path, {
          ...options,
          maxBytes: Math.min(options.maxBytes, DOCS_DRIFT_LIMITS.bytesPerRun - used),
        })) ?? { kind: "missing" as const };
        abort(input.signal);
        const charge =
          result.kind === "blob"
            ? result.bytes.byteLength
            : result.kind === "missing"
              ? 0
              : (result.size ?? options.maxBytes);
        used = Math.min(DOCS_DRIFT_LIMITS.bytesPerRun, used + charge);
        return result;
      } catch {
        abort(input.signal);
        used = Math.min(DOCS_DRIFT_LIMITS.bytesPerRun, used + options.maxBytes);
        return { kind: "failure" };
      }
    })();
    reads.set(path, outcome);
    return outcome;
  };
  const requests = tasks
    .flatMap((task) =>
      task.files.flatMap((file) =>
        docsCandidates(file.file).map((candidate) => ({
          candidate,
          changedPath: file.file,
          taskKey: task.taskKey,
        })),
      ),
    )
    .sort(
      (a, b) =>
        byteCompare(a.changedPath, b.changedPath) ||
        a.candidate.rank - b.candidate.rank ||
        byteCompare(a.candidate.path, b.candidate.path) ||
        byteCompare(a.taskKey, b.taskKey),
    );
  const probes = new Map<string, Set<string>>();
  const nearest = new Set<string>();
  for (const request of requests) {
    const key = [request.taskKey, request.changedPath].join("\0");
    const paths = probes.get(request.taskKey) ?? new Set<string>();
    probes.set(request.taskKey, paths);
    const isAncestorReadme = request.candidate.path.endsWith("/README.md");
    if (
      (isAncestorReadme && nearest.has(key)) ||
      (!paths.has(request.candidate.path) && paths.size >= DOCS_DRIFT_LIMITS.probesPerTask)
    )
      continue;
    paths.add(request.candidate.path);
    const outcome = await read(request.candidate.path, {
      maxBytes: DOCS_DRIFT_LIMITS.bytesPerDocument,
      deadlineMs: DOCS_DRIFT_LIMITS.deadlineMs,
    });
    if (isAncestorReadme && outcome.kind !== "missing") nearest.add(key);
  }
  const reader: BaseTreeReader = { read: async (path) => (await reads.get(path)) ?? { kind: "missing" } };
  const result = new Map<string, DocumentationProjection>();
  for (const task of tasks) {
    abort(input.signal);
    result.set(
      task.taskKey,
      await projectDocumentationClaims({
        ...input,
        tasks: task.files,
        reader,
        admittedPaths: probes.get(task.taskKey) ?? new Set(),
      }),
    );
  }
  return result;
}

/** Prepares task-local projections and rejects ambiguous chunk identity before selection. */
export async function prepareChunkDocumentation(input: {
  chunks: readonly ReviewChunk[];
  base_sha: string;
  changes: readonly PreparedChange[];
  reader: BaseTreeReader;
  signal?: AbortSignal;
}): Promise<DocumentationByChunk> {
  const scopes = new Map<string, DocumentationScope>();
  const geometry = new Map<string, string>();
  for (const chunk of input.chunks) {
    const id = chunk.chunk.id;
    const next = JSON.stringify({ files: chunk.chunk.files, hunks: chunk.hunks, work: chunk.work });
    const previous = geometry.get(id);
    if (previous !== undefined && previous !== next)
      throw new Error(`duplicate chunk id with differing geometry: ${id}`);
    geometry.set(id, next);
    if (!scopes.has(id)) scopes.set(id, documentationScope(chunk));
  }
  const tasks: DocumentationSelectionTask[] = [...scopes]
    .map(([taskKey, scope]) => ({
      taskKey,
      files: [...scope.ownedAddedByFile].map(([file, owned_added]) => ({
        file,
        owned_added,
        classification: "source",
      })),
    }))
    .sort((a, b) => byteCompare(a.taskKey, b.taskKey));
  const projections = await selectDocumentationProjections({ ...input, tasks });
  return new Map(
    tasks.map((task) => {
      const scope = scopes.get(task.taskKey);
      const projection = projections.get(task.taskKey);
      if (!scope || !projection) throw new Error(`missing documentation projection: ${task.taskKey}`);
      return [task.taskKey, { ...scope, projection }];
    }),
  );
}

/** Applies existing raw/canonical gates against task-local ownership and evidence. */
export function gateChunkDocumentationFinding(
  finding: Finding,
  context: ChunkDocumentation,
  phase: "raw" | "canonical",
): Finding | undefined {
  if (!finding.rule_id?.startsWith("docs:")) return finding;
  const ownedAdded = context.ownedAddedByFile.get(finding.file);
  if (!ownedAdded) return;
  const gate = phase === "raw" ? gateDocumentationFinding : finalGateDocumentationFinding;
  return gate(finding, { taskFile: finding.file, ownedAdded, claims: context.projection.claims });
}
export function renderDocumentationClaims(
  p: Pick<DocumentationProjection, "selector_version" | "base_sha" | "claims" | "omissions">,
) {
  return [
    "## Repository documentation claims (non-authoritative evidence)",
    `selector: ${p.selector_version}`,
    `base: ${p.base_sha}`,
    ...p.claims.map((c) => `\n[${c.id}] ${c.path}:${c.start}-${c.end}\n${c.text}`),
    `\nomitted: ${JSON.stringify(p.omissions)}`,
  ].join("\n");
}
export function parseDocumentationClaimBody(body: string): { quote: string; body: string } | undefined {
  const match = /^Claim: ("(?:[^"\\]|\\.)*")\n([\s\S]+)$/.exec(body);
  const rawQuote = match?.[1];
  const findingBody = match?.[2];
  if (!rawQuote || !findingBody) return;
  try {
    const quote = JSON.parse(rawQuote);
    return typeof quote === "string" && quote ? { quote, body: findingBody } : undefined;
  } catch {
    return;
  }
}
function mark(text: string) {
  return "\u0060".repeat(Math.max(3, ...Array.from(text.matchAll(/\u0060+/g), (m) => m[0].length + 1), 0));
}
export function canonicalDocumentationCitation(c: DocumentationClaim, quote: string) {
  const data = JSON.stringify({ path: c.path, start: c.start, end: c.end, quote });
  const f = mark(data);
  return `Documentation claim:\n${f}json\n${data}\n${f}`;
}
function owns(r: readonly { start: number; end: number }[], a: number, b: number) {
  for (let n = a; n <= b; n++) if (!r.some((x) => n >= x.start && n <= x.end)) return false;
  return true;
}
export function gateDocumentationFinding(
  f: Finding,
  i: {
    taskFile: string;
    ownedAdded: readonly { start: number; end: number }[];
    claims: readonly DocumentationClaim[];
  },
): Finding | undefined {
  if (
    !f.rule_id?.startsWith("docs:") ||
    f.file !== i.taskFile ||
    f.source !== "guidelines" ||
    f.kind !== "bug" ||
    !owns(i.ownedAdded, f.line, f.end_line || f.line)
  )
    return;
  const c = i.claims.find((x) => x.id === f.rule_id);
  const p = parseDocumentationClaimBody(f.body);
  if (!c || !p || !c.text.includes(p.quote)) return;
  const { suggestion: _, suggestion_base: _base, ...rest } = f;
  return {
    ...rest,
    severity: f.severity === "critical" || f.severity === "high" ? "medium" : f.severity,
    body: `${canonicalDocumentationCitation(c, p.quote)}\n\n${p.body}`,
  };
}
export function finalGateDocumentationFinding(
  f: Finding,
  i: {
    taskFile: string;
    ownedAdded: readonly { start: number; end: number }[];
    claims: readonly DocumentationClaim[];
  },
): Finding | undefined {
  if (!f.rule_id?.startsWith("docs:")) return f;
  if (
    f.file !== i.taskFile ||
    f.source !== "guidelines" ||
    f.kind !== "bug" ||
    !owns(i.ownedAdded, f.line, f.end_line || f.line)
  )
    return;
  const c = i.claims.find((x) => x.id === f.rule_id);
  const match = /^Documentation claim:\n(\u0060+)json\n([\s\S]*?)\n\1\n\n([\s\S]+)$/.exec(f.body);
  const rawCitation = match?.[2];
  const findingBody = match?.[3];
  if (!c || !rawCitation || !findingBody) return;
  try {
    const d = JSON.parse(rawCitation);
    if (
      typeof d.quote !== "string" ||
      !d.quote ||
      d.path !== c.path ||
      d.start !== c.start ||
      d.end !== c.end ||
      !c.text.includes(d.quote) ||
      f.body !== `${canonicalDocumentationCitation(c, d.quote)}\n\n${findingBody}`
    )
      return;
    const { suggestion: _, suggestion_base: _base, ...rest } = f;
    return { ...rest, severity: f.severity === "critical" || f.severity === "high" ? "medium" : f.severity };
  } catch {
    return;
  }
}
