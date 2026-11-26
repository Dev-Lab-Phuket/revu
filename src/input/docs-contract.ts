import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, resolve, sep } from "node:path";
import contractPrompt from "../../prompts/docs-contract.md" with { type: "text" };
import { type Prices, calculateCost } from "../cost.ts";
import type { Runner } from "../runner/runner.ts";
import type { ReviewConfig, ReviewTaskIdentity, ReviewTaskRoutingPlan } from "../stages/review.ts";
import type { DiffHunk, Finding, ReviewInput } from "../types.ts";
import type { ReviewChunk } from "./chunk.ts";
import { fenceFor } from "./pack.ts";
import { type FileClassification, classifyFile } from "./selection.ts";

export const DOCS_CONTRACT_VERSION = "docs-contract-v1";
export const DOCS_CONTRACT_CHUNK_PREFIX = "docs-contract-v1:";
const MAX_HEAD_BYTES = 256 * 1024;
const ASSERTIONS =
  "is are has have does do returns return accepts accept rejects reject supports support uses use keeps keep preserves preserve removes remove allows allow requires require stores store sends send reads read writes write validates validate prevents prevent includes include excludes exclude defaults default emits emit runs run matches match handles handle produces produce provides provide releases release never always only must cannot fails refuses skips retries exits prints ignores blocks limits caps caches".split(
    " ",
  );
const HEDGES =
  "will would could should may might someday eventually future planned proposed intended aims hope hopefully perhaps possibly probably typically usually optionally".split(
    " ",
  );
const STOPWORDS =
  "about above after again against also among before being below between both claim claims code contract documentation document documents during each either every example examples file files from further here into itself just more most much must neither only other ours over same section sections shall some source such than that their theirs them then there these they this those through under until very what when where which while with without your".split(
    " ",
  );
const EXCLUDED =
  /\b(future|roadmap|todo|plans?|planning|proposals?|proposed|aspirations?|wishlist|backlog|changelog|history|historical|releases?|not yet|upcoming|goals?)\b/i;
const bytewise = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const digest = (domain: string, value: unknown) =>
  createHash("sha256")
    .update(JSON.stringify([domain, value]))
    .digest("hex");

export interface ContractClaim {
  file: string;
  line: number;
  text: string;
  identifiers: string[];
  prose: string[];
}
export interface ContractEvidence {
  file: string;
  new_start: number;
  text: string;
  truncated: boolean;
  matches: { claim: number; terms: string[]; score: number }[];
}
export interface DocsContract {
  version: typeof DOCS_CONTRACT_VERSION;
  digest: string;
  claims: ContractClaim[];
  evidence: ContractEvidence[];
  structure: { file: string; mode: "head" | "hunk-local" }[];
  omissions: Record<string, number>;
  status: "complete" | "incomplete";
  stopwords: string[];
  hunks: DiffHunk[];
  block: string;
}

/** Diff rows remain context; eligibility is always taken from added_lines. */
function rows(hunk: DiffHunk): { line: number; text: string; added: boolean }[] {
  let line = hunk.new_start;
  return hunk.text
    .split(/\r?\n/)
    .slice(1)
    .flatMap((row) => {
      if (
        row.startsWith("+") ||
        row.startsWith(" ") ||
        (row === "" && line < hunk.new_start + hunk.new_lines)
      ) {
        const item = { line: line++, text: row.slice(1), added: row.startsWith("+") };
        return [item];
      }
      return [];
    });
}

/** Oversized hunks become bounded new-side projections, never purported full diffs/files. */
function sourceWindows(
  hunk: DiffHunk,
  omit: (key: string, count?: number) => void,
): (DiffHunk & { source_window?: true; origin?: string })[] {
  if (Buffer.byteLength(hunk.text) <= 4096) return [hunk];
  const windows: (DiffHunk & { source_window: true; origin: string })[] = [];
  const addedLines = new Set(hunk.added_lines);
  let selected: ReturnType<typeof rows> = [];
  let selectedBytes = 0;
  const header = (start: number, count: number) =>
    `@@ +${start},${count} @@ partial new-side source window; + added, space context; deletions omitted; not full file\n`;
  const flush = () => {
    const first = selected[0];
    if (!first) return;
    windows.push({
      file: hunk.file,
      text:
        header(first.line, selected.length) +
        selected.map((row) => `${row.added ? "+" : " "}${row.text}`).join("\n"),
      new_start: first.line,
      new_lines: selected.length,
      added_lines: selected.filter((row) => row.added && addedLines.has(row.line)).map((row) => row.line),
      source_window: true,
      origin: JSON.stringify([hunk.file, hunk.new_start]),
    });
    selected = [];
    selectedBytes = 0;
  };
  for (const row of rows(hunk)) {
    const rowBytes = 1 + Buffer.byteLength(row.text);
    const nextBytes = selectedBytes + (selected.length ? 1 : 0) + rowBytes;
    if (Buffer.byteLength(header(selected[0]?.line ?? row.line, selected.length + 1)) + nextBytes > 4096)
      flush();
    if (Buffer.byteLength(header(row.line, 1)) + rowBytes > 4096) {
      omit("source_oversized_line_bytes", Buffer.byteLength(row.text));
      continue;
    }
    selectedBytes += (selected.length ? 1 : 0) + rowBytes;
    selected.push(row);
  }
  flush();
  omit("source_windows", windows.length);
  return windows;
}

function stem(word: string): string {
  for (const suffix of ["ingly", "edly", "ation", "ments", "ing", "ment", "ies", "ers", "ed", "es", "s"]) {
    if (word.endsWith(suffix) && word.length - suffix.length >= 4) return word.slice(0, -suffix.length);
  }
  return word;
}
function words(text: string, stops: ReadonlySet<string>): string[] {
  const split = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2");
  return [
    ...new Set(
      (split.toLowerCase().match(/[a-z]{4,}/g) ?? [])
        .filter((word) => !stops.has(word))
        .map(stem)
        .filter((word) => !stops.has(word)),
    ),
  ].sort(bytewise);
}
function identifiers(text: string): string[] {
  const found = [
    ...[...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1] ?? ""),
    ...(text.match(
      /--[a-z][a-z0-9-]*|[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+|\b[a-z]+(?:[A-Z][A-Za-z0-9]*)+\b|\b[A-Za-z]+(?:[_-][A-Za-z0-9]+)+\b/g,
    ) ?? []),
  ];
  return [...new Set(found.filter((term) => term.length >= 3 && term.length <= 80))].sort(bytewise);
}

/** Scan each line once: code spans outside comments, raw closers inside comments. */
function commentState(
  text: string,
  initiallyActive = false,
): { index: number; active: boolean; ambiguous: boolean } {
  let active = initiallyActive;
  const runs = [...text.matchAll(/`+/g)].map((match) => ({ start: match.index, length: match[0].length }));
  const queues = new Map<number, { indices: number[]; cursor: number }>();
  for (let i = 0; i < runs.length; i++) {
    const length = runs[i]?.length ?? 0;
    const queue = queues.get(length) ?? { indices: [], cursor: 0 };
    queue.indices.push(i);
    queues.set(length, queue);
  }
  let cursor = 0;
  let runIndex = 0;
  let first = -1;
  let ambiguous = false;
  while (true) {
    if (active) {
      const close = text.indexOf("-->", cursor);
      if (close < 0) break;
      cursor = close + 3;
      active = false;
    }
    let opener = text.indexOf("<!--", cursor);
    let unmatched = false;
    while (runIndex < runs.length && opener >= 0) {
      const run = runs[runIndex];
      if (!run || run.start > opener) break;
      if (run.start < cursor) {
        runIndex++;
        continue;
      }
      const queue = queues.get(run.length);
      if (!queue) break;
      while ((queue.indices[queue.cursor] ?? Number.POSITIVE_INFINITY) <= runIndex) queue.cursor++;
      const endIndex = queue.indices[queue.cursor];
      const end = endIndex === undefined ? undefined : runs[endIndex];
      if (!end) {
        unmatched = true;
        runIndex++;
        continue;
      }
      const after = end.start + end.length;
      if (opener < after) opener = text.indexOf("<!--", after);
      runIndex = (endIndex ?? runIndex) + 1;
    }
    if (opener < 0) break;
    if (first < 0) first = opener;
    ambiguous ||= unmatched;
    active = true;
    cursor = opener + 4;
  }
  return { index: first, active, ambiguous };
}
/** Track full-document state, including excluded ancestor sections. */
function proseLines(
  lines: { line: number; text: string }[],
  omit: (key: string, count?: number) => void,
): Map<number, string> {
  const eligible = new Map<number, string>();
  let fence: { char: string; length: number; depth: number } | undefined;
  let comment = false;
  let front = false;
  const headings: { level: number; excluded: boolean; depth: number }[] = [];
  let list: { depth: number; indent: number; blank: boolean } | undefined;
  let paragraphDepth: number | undefined;
  for (let index = 0; index < lines.length; index++) {
    const row = lines[index];
    if (!row) continue;
    const raw = row.text;
    const trim = raw.trim();
    if (row.line === 1 && /^(---|\+\+\+)$/.test(trim)) {
      front = true;
      continue;
    }
    if (front) {
      if (/^(---|\+\+\+)$/.test(trim)) front = false;
      continue;
    }
    if (comment) {
      paragraphDepth = undefined;
      const state = commentState(raw, true);
      comment = state.active;
      if (state.ambiguous) omit("ambiguous_comment_structure");
      continue;
    }
    const prefix = /^(?: {0,3}>[ \t]?)+/.exec(raw)?.[0] ?? "";
    const depth = (prefix.match(/>/g) ?? []).length;
    const fenceText = raw.slice(prefix.length);
    const previousParagraphDepth = paragraphDepth;
    if (!fenceText.trim() || paragraphDepth !== depth) paragraphDepth = undefined;
    while (headings.length && (headings.at(-1)?.depth ?? 0) > depth) headings.pop();
    if (fence && fence.depth > 0 && depth < fence.depth) fence = undefined;
    // List containers are deliberately unsupported: exclude their continuation/lazy rows
    // until a blank followed by a dedent proves we are outside the container.
    if (!fence) {
      const item = /^( {0,3})(?:[-+*]|\d{1,9}[.)])([ \t]+)/.exec(fenceText);
      if (item || list) paragraphDepth = undefined;
      if (list) {
        const blank = !fenceText.trim();
        const indent = fenceText.match(/^ */)?.[0].length ?? 0;
        if (
          !blank &&
          list.blank &&
          (depth < list.depth || (depth === list.depth && indent < list.indent && !item))
        )
          list = undefined;
        else {
          list.blank = blank;
          omit("unsupported_list_structure");
          continue;
        }
      }
      if (item) {
        list = { depth, indent: item[0].length - (item[2]?.length ?? 0) + 1, blank: false };
        omit("unsupported_list_structure");
        continue;
      }
    }
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(fenceText)?.[1];
    if (fence) {
      paragraphDepth = undefined;
      if (
        marker &&
        depth === fence.depth &&
        marker[0] === fence.char &&
        marker.length >= fence.length &&
        new RegExp(`^${fence.char}{${fence.length},}\\s*$`).test(fenceText.trim())
      )
        fence = undefined;
      continue;
    }
    const indented = /^ {4}|^\t/.test(fenceText);
    const ambiguousContinuation =
      indented && previousParagraphDepth !== undefined && previousParagraphDepth !== depth;
    if (indented && paragraphDepth !== depth && !ambiguousContinuation) continue;
    if (marker) {
      paragraphDepth = undefined;
      fence = { char: marker[0] ?? "`", length: marker.length, depth };
      continue;
    }
    const openingComment = commentState(fenceText);
    if (openingComment.index >= 0) {
      if (openingComment.ambiguous) omit("ambiguous_comment_structure");
      comment = openingComment.active;
      if (ambiguousContinuation) omit("ambiguous_comment_structure");
      paragraphDepth = comment || !fenceText.slice(0, openingComment.index).trim() ? undefined : depth;
      continue;
    }
    if (ambiguousContinuation) paragraphDepth = previousParagraphDepth;
    if (indented) continue;
    const atx = /^ {0,3}(#{1,6})\s+(.+)$/.exec(fenceText);
    const nextRaw = lines[index + 1]?.text ?? "";
    const nextPrefix = /^(?: {0,3}>[ \t]?)+/.exec(nextRaw)?.[0] ?? "";
    const next = (nextPrefix.match(/>/g) ?? []).length === depth ? nextRaw.slice(nextPrefix.length) : "";
    const setext = fenceText.trim() && /^ {0,3}(?:={3,}|-{3,})\s*$/.test(next);
    if (atx || setext) {
      paragraphDepth = undefined;
      const level = atx ? (atx[1]?.length ?? 1) : next.trim().startsWith("=") ? 1 : 2;
      while (headings.length && headings.at(-1)?.depth === depth && (headings.at(-1)?.level ?? 0) >= level)
        headings.pop();
      headings.push({ level, excluded: EXCLUDED.test(atx?.[2] ?? fenceText.trim()), depth });
      if (setext) index++;
      continue;
    }
    if (!fenceText.trim() || /^(?:[-*_]\s*){3,}$/.test(fenceText.trim())) {
      paragraphDepth = undefined;
      continue;
    }
    paragraphDepth = depth;
    if (/^\|.*\||^!?\[|^<|^https?:\/\//.test(fenceText.trim())) continue;
    if (headings.some((heading) => heading.excluded)) continue;
    const text = trim
      .replace(/^(?:>\s*|[-+*]\s+|\d+[.)]\s+)+/, "")
      .replace(/(^|\s)[*_]{1,2}(?=\S)|(?<=\S)[*_]{1,2}(?=\s|[.,;:]|$)/g, "$1")
      .trim();
    const tokens =
      text
        .toLowerCase()
        .replace(/can[’']t\b/g, "cannot")
        .match(/[a-z]+/g) ?? [];
    if (
      text.length > 400 ||
      tokens.length < 4 ||
      !tokens.some((word) => ASSERTIONS.includes(word)) ||
      tokens.some((word) => HEDGES.includes(word)) ||
      /\b(future|roadmap|todo|planned|proposed|intended|aspirations?|wishlist|backlog|not yet|upcoming|goals?)\b/i.test(
        text,
      )
    )
      continue;
    eligible.set(row.line, text);
  }
  return eligible;
}

async function headText(
  cwd: string,
  file: string,
  oid: string | undefined,
): Promise<{ lines: string[]; verified: boolean } | undefined> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const root = await realpath(cwd);
    const target = resolve(root, file);
    if (!target.startsWith(root + sep) || (await realpath(target)) !== target) return;
    handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_HEAD_BYTES) return;
    const bytes = Buffer.alloc(MAX_HEAD_BYTES + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead > MAX_HEAD_BYTES) return;
    const content = bytes.subarray(0, bytesRead);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(content);
    if (text.includes("\0")) return;
    const algorithm = /^[a-f0-9]{40}$/.test(oid ?? "")
      ? "sha1"
      : /^[a-f0-9]{64}$/.test(oid ?? "")
        ? "sha256"
        : undefined;
    const verified =
      algorithm !== undefined &&
      createHash(algorithm).update(`blob ${bytesRead}\0`).update(content).digest("hex") === oid;
    return { lines: text.split(/\r?\n/), verified };
  } catch {
    return;
  } finally {
    await handle?.close();
  }
}

/** Bounded head reads; a missing structure snapshot is explicitly incomplete. */
export async function selectDocsContract(
  input: ReviewInput & { head_blobs?: Map<string, string> | null },
  classifications?: Record<string, FileClassification>,
): Promise<DocsContract> {
  const classification = (file: string) => classifications?.[file] ?? classifyFile(file);
  const omissions: Record<string, number> = {};
  const omit = (key: string, count = 1) => {
    if (count > 0) omissions[key] = (omissions[key] ?? 0) + count;
  };
  const repoName = basename(input.repo).toLowerCase();
  const stopwords = [...new Set([...STOPWORDS, ...ASSERTIONS, ...HEDGES, repoName])].sort(bytewise);
  const stops = new Set(stopwords);
  const files = [
    ...new Set(
      input.hunks
        .filter(
          (h) => classification(h.file) === "docs" && !EXCLUDED.test(basename(h.file).replace(/[_.-]/g, " ")),
        )
        .map((h) => h.file),
    ),
  ].sort(bytewise);
  omit("documents", Math.max(0, files.length - 4));
  const claims: ContractClaim[] = [];
  const structure: DocsContract["structure"] = [];
  let addedCount = 0;
  let termCount = 0;
  for (const file of files.slice(0, 4)) {
    let documentationBytes = 0;
    const hunks = input.hunks
      .filter((h) => h.file === file)
      .sort((a, b) => a.new_start - b.new_start)
      .filter((h) => {
        const bytes = Buffer.byteLength(h.text);
        if (bytes <= 32768 && documentationBytes + bytes <= 128 * 1024) {
          documentationBytes += bytes;
          return true;
        }
        omit("documentation_hunks");
        omit("documentation_bytes", bytes);
        return false;
      });
    const head = await headText(input.cwd, file, input.head_blobs?.get(file));
    const newRows = hunks.flatMap(rows);
    const mismatch = head ? newRows.filter((row) => head.lines[row.line - 1] !== row.text) : [];
    if (mismatch.length) omit("claim_head_mismatch", mismatch.length);
    const verified = !!head?.verified && mismatch.length === 0;
    structure.push({ file, mode: verified ? "head" : "hunk-local" });
    if (!verified) omit("structure_unverified");
    // Mid-file fallback cannot establish opening fence/comment/metadata state.
    const eligible =
      verified && head
        ? proseLines(
            head.lines.map((text, index) => ({ line: index + 1, text })),
            omit,
          )
        : new Map(
            hunks
              .filter((h) => {
                if (h.new_start === 1 && mismatch.length === 0) return true;
                omit("uncertain_structure");
                return false;
              })
              .flatMap((h) => [...proseLines(rows(h), omit)]),
          );
    const additions = hunks
      .flatMap((h) => rows(h).filter((row) => row.added && h.added_lines.includes(row.line)))
      .sort((a, b) => a.line - b.line);
    const seen = new Set<number>();
    for (const row of additions) {
      if (seen.has(row.line)) continue;
      seen.add(row.line);
      if (++addedCount > 200) {
        omit("added_lines");
        continue;
      }
      const text = eligible.get(row.line);
      if (!text || mismatch.some((item) => item.line === row.line)) continue;
      if (claims.length >= 32) {
        omit("claims");
        continue;
      }
      const ids = identifiers(text);
      const prose = words(text, stops);
      const terms = [
        ...ids.map((term) => ({ term, tier: "id" })),
        ...prose.map((term) => ({ term, tier: "prose" })),
      ];
      const selected = terms.slice(0, Math.min(12, Math.max(0, 128 - termCount)));
      omit("terms", terms.length - selected.length);
      termCount += selected.length;
      claims.push({
        file,
        line: row.line,
        text,
        identifiers: selected.filter((t) => t.tier === "id").map((t) => t.term),
        prose: selected.filter((t) => t.tier === "prose").map((t) => t.term),
      });
    }
  }
  let sourceBytes = 0;
  const sourceHunks = input.hunks
    .filter((h) => classification(h.file) === "source")
    .sort((a, b) => bytewise(a.file, b.file) || a.new_start - b.new_start);
  omit("source_scan_hunks", Math.max(0, sourceHunks.length - 256));
  const sources = sourceHunks
    .slice(0, 256)
    .filter((hunk) => {
      const bytes = Buffer.byteLength(hunk.text);
      if (sourceBytes + bytes > 256 * 1024) {
        omit("source_scan_bytes", bytes);
        return false;
      }
      sourceBytes += bytes;
      return true;
    })
    .flatMap((hunk) => sourceWindows(hunk, omit))
    .map((hunk) => {
      const addedLines = new Set(hunk.added_lines);
      const added = rows(hunk)
        .filter((row) => row.added && addedLines.has(row.line))
        .map((row) => row.text)
        .join("\n");
      const context = hunk.source_window ? "" : (hunk.text.split("\n")[0]?.replace(/^@@.*?@@/, "") ?? "");
      const declarations = [
        ...added.matchAll(
          /\b(?:function|class|interface|type|enum|const|let|var|def|fn|func|struct|void|bool|int|string|Future)\s+([A-Za-z_$][\w$]*)|\b([A-Za-z_$][\w$]*)\s*\([^;{}]*\)\s*(?:=>|\{|:)/g,
        ),
      ]
        .map((m) => m[1] ?? m[2] ?? "")
        .join(" ");
      return {
        hunk,
        ids: new Set(
          [...hunk.file.matchAll(/[^\s]+/g)]
            .map((m) => m[0])
            .concat(
              added.match(/--[a-z][a-z0-9-]*|[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+|[A-Za-z_$][\w$.-]*/g) ??
                [],
            ),
        ),
        prose: new Set(words(`${added} ${context}`, stops)),
        declarations: new Set(words(`${declarations} ${context}`, stops)),
      };
    });
  const common = new Set<string>();
  const sourceTerms = new Map<string, Set<string>>();
  for (const source of sources) {
    const key = source.hunk.origin ?? JSON.stringify([source.hunk.file, source.hunk.new_start]);
    const terms = sourceTerms.get(key) ?? new Set<string>();
    for (const term of source.prose) terms.add(term);
    sourceTerms.set(key, terms);
  }
  if (sourceTerms.size >= 4) {
    const frequencies = new Map<string, number>();
    for (const terms of sourceTerms.values())
      for (const term of terms) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
    for (const [term, count] of frequencies) if (count > sourceTerms.size / 2) common.add(term);
  }
  const ranked = sources
    .map((source) => {
      const matches = claims.flatMap((claim, index) => {
        const exact = claim.identifiers.filter((term) => source.ids.has(term));
        const prose = claim.prose.filter((term) => !common.has(term) && source.prose.has(term));
        const score =
          exact.length * 3 + prose.reduce((sum, term) => sum + (source.declarations.has(term) ? 2 : 1), 0);
        return score >= 2
          ? [{ claim: index, terms: [...new Set([...exact, ...prose])].sort(bytewise), score }]
          : [];
      });
      return { ...source, matches, score: Math.max(0, ...matches.map((m) => m.score)) };
    })
    .filter((item) => item.matches.length)
    .sort(
      (a, b) =>
        b.score - a.score || bytewise(a.hunk.file, b.hunk.file) || a.hunk.new_start - b.hunk.new_start,
    );
  const evidence: ContractEvidence[] = [];
  let bytes = 0;
  for (const item of ranked) {
    const length = Buffer.byteLength(item.hunk.text);
    // Do not claim a match whose supporting bytes would be omitted.
    if (evidence.length >= 12 || length > 4096 || bytes + length > 16384) {
      omit("evidence_hunks");
      omit("evidence_bytes", length);
      continue;
    }
    bytes += length;
    evidence.push({
      file: item.hunk.file,
      new_start: item.hunk.new_start,
      text: item.hunk.text,
      truncated: item.hunk.source_window === true,
      matches: item.matches,
    });
  }
  const matched = new Set(evidence.flatMap((item) => item.matches.map((match) => match.claim)));
  const owned = claims.filter((_, index) => matched.has(index));
  omit("unmatched_claims", claims.length - owned.length);
  const remap = new Map(claims.map((claim, index) => [index, owned.indexOf(claim)]));
  for (const item of evidence) for (const match of item.matches) match.claim = remap.get(match.claim) ?? -1;
  const hunks = input.hunks
    .filter((h) => owned.some((claim) => claim.file === h.file && h.added_lines.includes(claim.line)))
    .sort((a, b) => bytewise(a.file, b.file) || a.new_start - b.new_start)
    .map((h) => ({
      ...h,
      added_lines: h.added_lines.filter((line) =>
        owned.some((claim) => claim.file === h.file && claim.line === line),
      ),
    }));
  const data = {
    version: DOCS_CONTRACT_VERSION as typeof DOCS_CONTRACT_VERSION,
    option: true,
    prompt: contractPrompt,
    claims: owned,
    evidence,
    structure,
    omissions,
    stopwords,
    hunks,
    common: [...common].sort(bytewise),
  };
  const text = JSON.stringify(
    {
      claims: owned,
      evidence,
      structure,
      omissions,
      status: Object.keys(omissions).length ? "incomplete" : "complete",
    },
    null,
    2,
  );
  const fence = fenceFor(text);
  const block = [
    contractPrompt.trim(),
    `Owned claim lines: ${owned.map((claim) => `${JSON.stringify(claim.file)}:${claim.line}`).join(", ")}`,
    `${fence}json\n${text}\n${fence}`,
  ].join("\n\n");
  return {
    ...data,
    digest: digest("docs-contract-selection", data),
    status: Object.keys(omissions).length ? "incomplete" : "complete",
    block,
  };
}

export function docsContractOwns(
  contract: DocsContract,
  finding: Pick<Finding, "file" | "line" | "end_line">,
): boolean {
  const end = finding.end_line ?? finding.line;
  if (
    !Number.isSafeInteger(finding.line) ||
    !Number.isSafeInteger(end) ||
    end < finding.line ||
    end - finding.line >= 32
  )
    return false;
  for (let line = finding.line; line <= end; line++)
    if (!contract.claims.some((claim) => claim.file === finding.file && claim.line === line)) return false;
  return true;
}

export function appendDocsContract(
  chunks: ReviewChunk[],
  plan: ReviewTaskRoutingPlan,
  contract: DocsContract | undefined,
  reviewer: ReviewConfig | undefined,
): void {
  if (!contract?.claims.length) return;
  if (reviewer?.source !== "correctness")
    throw new Error("docsContract requires active correctness reviewer");
  if (plan.tasks.some((task) => task.docs_contract)) throw new Error("docsContract already appended");
  const first = chunks[0];
  if (!first) throw new Error("docsContract requires ordinary review chunks");
  const id =
    DOCS_CONTRACT_CHUNK_PREFIX +
    digest("docs-contract-chunk", [contract.digest, first.base_sha, first.head_sha]);
  const files = [...new Set(contract.claims.map((claim) => claim.file))].sort(bytewise);
  const index = chunks.length;
  const { caller_evidence: _callerEvidence, ...base } = first;
  chunks.push({
    ...base,
    hunks: contract.hunks,
    changed_files: files,
    work: { kind: "ordinary", semantic_id: id },
    chunk: {
      id,
      index,
      total: index + 1,
      files,
      other_files: [],
      classification: "docs",
      classification_mix: ["docs"],
    },
  });
  const task: ReviewTaskRoutingPlan["tasks"][number] = {
    reviewer: "correctness",
    model: reviewer.model,
    variant: reviewer.variant,
    chunk_id: id,
    kind: "ordinary",
    task_id: digest("docs-contract-task", [id, contract.digest, reviewer.model, reviewer.variant]),
    classification: "docs",
    classification_mix: ["docs"],
    chunk_index: index,
    sample_index: 0,
    task_index: plan.tasks.length,
    docs_contract: contract.digest,
    runnable: true,
  };
  plan.tasks.push(task);
  plan.runnable.push(task);
  plan.logicalRuns++;
  plan.runnableRuns++;
}

export function validateDocsContractTask(
  task: ReviewTaskIdentity,
  chunk: ReviewChunk,
  contract: DocsContract,
): void {
  const id =
    DOCS_CONTRACT_CHUNK_PREFIX +
    digest("docs-contract-chunk", [contract.digest, chunk.base_sha, chunk.head_sha]);
  const taskId = digest("docs-contract-task", [id, contract.digest, task.model, task.variant]);
  if (
    task.docs_contract !== contract.digest ||
    task.task_id !== taskId ||
    task.chunk_id !== id ||
    chunk.chunk.id !== id ||
    task.reviewer !== "correctness" ||
    task.custom_agent_identity ||
    task.sample_index !== 0 ||
    task.kind !== "ordinary" ||
    digest("docs-contract-hunks", chunk.hunks) !== digest("docs-contract-hunks", contract.hunks)
  )
    throw new Error("invalid docsContract task");
}

export function docsContractSurcharge(
  contract: DocsContract | undefined,
  model: string,
  turns: number,
  runner: Pick<Runner, "billingForModel">,
  prices: Prices,
): number | null {
  if (!contract?.claims.length || runner.billingForModel?.(model) === "subscription") return 0;
  const input =
    Math.ceil(
      (Buffer.byteLength(contract.block) +
        contract.hunks.reduce((sum, hunk) => sum + Buffer.byteLength(hunk.text), 0)) /
        3,
    ) * turns;
  const cost = calculateCost(
    model,
    { input, cache_read: 0, cache_write: 0, output: 0, reasoning: 0 },
    prices,
  );
  return cost.priced ? cost.cost_usd : null;
}

export function addDocsContractEstimate(estimate: number | null, surcharge: number | null): number | null {
  return estimate === null ? null : estimate + (surcharge ?? 0);
}
