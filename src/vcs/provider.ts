// DESIGN stage 7 and 8. `gh` first. Every posted comment carries a hidden marker
// `<!-- revu:<fingerprint> -->`; the summary carries `<!-- revu:summary -->`.

import { renderCustomAgentFooter, stripCustomAgentFooter } from "../output/custom-agent-footer.ts";
import { renderSingleFindingFixPrompt } from "../output/fix-prompt.ts";
import type { ReviewBodyContext } from "../output/review-body.ts";
import { type ValidatedSuggestion, renderSuggestion, stripSuggestionSection } from "../output/suggestion.ts";
import type { Finding } from "../types.ts";

export interface InlineReviewComment {
  fingerprint: string;
  path: string;
  line: number;
  /** Inclusive end, only for a surviving host-generated native suggestion. */
  end_line?: number;
  side: "RIGHT";
  body: string;
}

/** The mutation transport never spawned a request. All other failures may be remote.
 * Preserve the cause for policy/diagnostics without inferring dispatch from messages. */
export class VcsWriteNotDispatched extends Error {
  constructor(cause: unknown) {
    super(`VCS write not dispatched: ${String(cause)}`, { cause });
    this.name = "VcsWriteNotDispatched";
  }
}

export interface VcsWriteOptions {
  /** Checked at transport dispatch, after asynchronous authentication/preparation. */
  beforeWrite?: () => void;
  signal?: AbortSignal;
}

export interface ReviewPostOptions extends VcsWriteOptions {
  commitId: string;
  event: "COMMENT" | "REQUEST_CHANGES";
  comments: InlineReviewComment[];
  summaryMarkdown: string;
  existingSummaryId?: string;
  reviewBody?: {
    context: ReviewBodyContext;
    findings: (Finding & { fingerprint: string })[];
  };
}

export const GITHUB_COMMENT_BODY_LIMIT = 60_000;
const GITHUB_COMMENT_MARKER = /\n*<!-- revu:[^>]* -->\s*$/;
const GITHUB_COMMENT_ELLIPSIS = "\n\n[revu: comment truncated]";
const REVU_MARKER = /^\s*<!--\s*revu:(?:[0-9a-f]{40}|summary|ack|still-present:[0-9a-f]{40})\s*-->\s*$/i;
const GITHUB_AGENT_PROMPT_START =
  "\n\n<!-- revu-agent-prompt:v1 -->\n<details>\n<summary>Prompt for AI agents</summary>\n\n";
const GITHUB_AGENT_PROMPT_END = "\n</details>";

export interface ReviewPostResult {
  commentIds: Record<string, string>;
  summaryId: string;
  reviewId?: string;
}

export interface PrRef {
  repo: string; // owner/name
  number: number;
}

export interface PrInfo extends PrRef {
  /** Live GitHub eligibility; absent legacy snapshots are not execution evidence. */
  state?: "OPEN" | "CLOSED" | "MERGED";
  base_sha: string;
  head_sha: string;
  base_ref: string;
  head_ref: string;
  author: string;
  // Optional for providers that do not expose GitHub draft metadata.
  is_draft?: boolean;
  head_repo?: string;
  is_cross_repository?: boolean;
}
export interface CreateRefResult {
  status: "created" | "exists";
  sha: string;
}
export interface CommitIdentity {
  name: string;
  email: string;
  date: string;
}
export interface CreateCommitFile {
  path: string;
  text: string;
  mode: "100644" | "100755";
}
export interface CreateCommitFromFilesOptions {
  repo: string;
  parent_sha: string;
  files: CreateCommitFile[];
  message: string;
  author: CommitIdentity;
}
export interface CreateCommitFromFilesResult {
  commit_sha: string;
  tree_sha: string;
  base_tree_sha: string;
  blob_count: number;
}
export interface CompareCommitsFile {
  status: "modified" | "added" | "deleted" | "renamed" | "copied";
  path: string;
  previous_path?: string;
}
export interface CompareCommitsResult {
  ahead_by: 1;
  total_commits: 1;
  files: CompareCommitsFile[];
}

export interface ThreadComment {
  id: string;
  author: string;
  author_is_bot: boolean;
  body: string;
  created_at: string;
  path: string;
  original_line: number | null;
  original_start_line?: number | null;
  original_commit_id: string | null;
}

export interface ReviewThread {
  id: string;
  fingerprint?: string;
  file: string;
  line: number;
  resolved: boolean;
  /** `undefined` means the provider did not test this capability. */
  viewer_can_resolve?: boolean;
  comments: ThreadComment[];
}

export interface ReviewThreadsResult {
  status: "ok" | "partial";
  threads: ReviewThread[];
  notes: string[];
}

/** Complete all-author inline-thread capture for benchmark goldens. */
export interface AllReviewThread {
  id: string;
  root: { id: string; body: string; author: string; author_type: string } | null;
  file: string | null;
  line: number | null;
  side: "LEFT" | "RIGHT" | null;
  original_line: number | null;
  start_line?: number | null;
  original_start_line?: number | null;
  original_commit: string | null;
  resolved: boolean;
  outdated: boolean;
  minimized: boolean;
  fingerprint: string | null;
}
export interface AllReviewThreadsResult {
  complete: boolean;
  reasons: string[];
  repo: string;
  pr: number;
  head_sha: string | null;
  base_sha: string | null;
  threads: AllReviewThread[];
}
/** Optional: providers without GraphQL review-thread support explicitly lack it. */
export interface AllReviewThreadsProvider {
  listAllThreads(ref: PrRef, options?: { signal?: AbortSignal }): Promise<AllReviewThreadsResult>;
}

export type CollaboratorPermission = "none" | "read" | "triage" | "write" | "maintain" | "admin";

export interface IssueComment {
  id: string;
  body: string;
  author: { login: string; type: string };
  author_association: string;
  performed_via_github_app?: { id: number } | null;
  created_at: string;
  updated_at: string;
}

export type IssueCommentReaction = "eyes" | "+1" | "confused";

export interface VcsIssue {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  state_reason?: "completed" | "not_planned" | "reopened";
  html_url: string;
  updated_at: string;
}
export interface VcsIssueListResult {
  issues: VcsIssue[];
  complete: boolean;
}

export interface VcsIssueCreate {
  title: string;
  body?: string;
}

export interface VcsIssueUpdate {
  title?: string;
  body?: string;
  state?: "closed";
  state_reason?: "completed";
}

export interface OriginalRefExcerpt {
  status: "ok" | "missing" | "error" | "truncated";
  path: string;
  sha: string;
  original_line: number;
  start_line: number;
  end_line: number;
  text: string;
  note?: string;
}

export interface CheckRunAnnotation {
  path: string;
  start_line: number | undefined;
  end_line: number | undefined;
  annotation_level: string | undefined;
  message: string | undefined;
}

export interface CheckRunAnnotationsResult {
  status: "ok" | "pending" | "missing" | "failed";
  annotations: CheckRunAnnotation[];
}

export interface VcsProvider {
  readonly name: string;
  prInfo(ref: PrRef): Promise<PrInfo>;
  prDiff(ref: PrRef): Promise<string>;
  /** Open-only discovery is eligibility evidence even when optional state is omitted.
   * Unlike prInfo(), callers need not infer eligibility from an absent state. */
  listOpenPrs(repo: string, author?: string): Promise<PrInfo[]>;
  currentPrNumber?(repoPath: string): Promise<number>;
  createRef?(repo: string, branch: string, sha: string, options?: VcsWriteOptions): Promise<CreateRefResult>;
  createCommitFromFiles?(options: CreateCommitFromFilesOptions): Promise<CreateCommitFromFilesResult>;
  compareCommits?(repo: string, parentSha: string, commitSha: string): Promise<CompareCommitsResult>;
  checkoutWorktree(ref: PrRef, destination: string, repoPath: string): Promise<void>;
  postReview(ref: PrRef, opts: ReviewPostOptions): Promise<ReviewPostResult>;
  currentUser(): Promise<string>;
  /** Lists review threads carrying exact revu fingerprint markers. */
  listThreads(ref: PrRef): Promise<ReviewThreadsResult>;
  /** Optional complete all-author capture; use AllReviewThreadsProvider to probe support. */
  listAllThreads?: AllReviewThreadsProvider["listAllThreads"];
  reply(ref: PrRef, threadId: string, body: string, options?: VcsWriteOptions): Promise<void>;
  resolveThread(ref: PrRef, threadId: string, options?: VcsWriteOptions): Promise<void>;
  collaboratorPermission?(ref: PrRef, login: string): Promise<CollaboratorPermission>;
  originalRefExcerpt?(
    ref: PrRef,
    opts: { sha: string; path: string; original_line: number; repoPath?: string; radius?: number },
  ): Promise<OriginalRefExcerpt>;
  /** Stage 0 `ci` sources. */
  checkRunAnnotations(repo: string, sha: string, checkName: string): Promise<CheckRunAnnotationsResult>;
  downloadArtifact(
    repo: string,
    sha: string,
    name: string,
    dest: string,
  ): Promise<"ok" | "pending" | "missing">;
  check(): Promise<{ ok: boolean; detail: string }>;
  listIssueComments?(ref: PrRef, options?: { since?: string; signal?: AbortSignal }): Promise<IssueComment[]>;
  postIssueComment?(ref: PrRef, body: string, options?: VcsWriteOptions): Promise<IssueComment>;
  getIssueComment?(ref: PrRef, commentId: string): Promise<IssueComment | null>;
  addIssueCommentReaction?(
    ref: PrRef,
    commentId: string,
    reaction: IssueCommentReaction,
    options?: VcsWriteOptions,
  ): Promise<{ id: string } | undefined> | Promise<void>;
  listIssueCommentReactions?(
    ref: PrRef,
    commentId: string,
    options: { content: IssueCommentReaction },
  ): Promise<{ id: string; user: { login: string } }[]>;
  deleteIssueCommentReaction?(
    ref: PrRef,
    commentId: string,
    reactionId: string,
    options?: VcsWriteOptions,
  ): Promise<"deleted" | "missing">;
  /** Optional bounded issue capability; providers may not support issue mutation. */
  listIssues?(repo: string): Promise<VcsIssueListResult>;
  createIssue?(repo: string, issue: VcsIssueCreate): Promise<VcsIssue>;
  updateIssue?(repo: string, number: number, patch: VcsIssueUpdate): Promise<VcsIssue>;
}

/** True only for GitHub authorization refusals; transport failures stay fatal. */
export function isResolvePermissionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (/rate limit|secondary rate|abuse/i.test(message)) return false;
  return /\b(?:401|403)\b|resource not accessible by integration|viewer.*cannot resolve|forbidden|unauthorized|not permitted/i.test(
    message,
  );
}

export function isRefConflictError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /^branch ref conflict: /.test(message);
}

export function inlineBody(
  finding: Finding & { fingerprint: string },
  suggestion?: ValidatedSuggestion,
): string {
  // Only host-validated output may create native suggestion directives.
  const authored = [...finding.body]
    .filter(isGithubCommentChar)
    .join("")
    .replace(
      /(`{3,}|~{3,})([ \t]*)(?:suggestion\b|[^\s`~]*&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);[^\s`~]*)/gi,
      "$1$2text",
    );
  const body = unfinishedFence(authored);
  const prompt = renderSingleFindingFixPrompt(finding);
  let longest = 2;
  for (const match of prompt.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
  const fence = "`".repeat(longest + 1);
  const generated = suggestion ? renderSuggestion(suggestion, finding) : "";
  const build = (section: string) =>
    `${body}${section}${renderCustomAgentFooter(finding.custom_agent_name)}${GITHUB_AGENT_PROMPT_START}${fence}text\n${prompt}\n${fence}${GITHUB_AGENT_PROMPT_END}\n\n<!-- revu:${finding.fingerprint} -->`;
  const rendered = build(generated);
  return generated && normalizeInlineCommentBody(rendered) !== rendered ? build("") : rendered;
}

export function stripAgentPrompt(body: string): string {
  return stripSuggestionSection(stripCustomAgentFooter(stripAgentPromptOnly(body)));
}

function stripAgentPromptOnly(body: string): string {
  const trailing = /\n(`{3,})\n<\/details>(\n\n<!-- revu:[^>]* -->\s*)$/.exec(body);
  if (trailing) {
    const opener = `${GITHUB_AGENT_PROMPT_START}${trailing[1]}text\n`;
    const start = body.lastIndexOf(opener, trailing.index);
    if (start >= 0) {
      const content = body.slice(start + opener.length, trailing.index);
      let longest = 0;
      for (const match of content.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
      if (longest < (trailing[1]?.length ?? 0))
        return `${stripCustomAgentFooter(body.slice(0, start))}${trailing[2]}`;
    }
    return stripCustomAgentFooter(body);
  }
  // Legacy v1 prompts had escaped HTML and no outer text fence.
  const start = body.lastIndexOf(GITHUB_AGENT_PROMPT_START);
  if (start < 0) return stripCustomAgentFooter(body);
  const end = body.indexOf(GITHUB_AGENT_PROMPT_END, start + GITHUB_AGENT_PROMPT_START.length);
  if (end < 0 || !/^\n\n<!-- revu:[^>]* -->\s*$/.test(body.slice(end + GITHUB_AGENT_PROMPT_END.length)))
    return stripCustomAgentFooter(body);
  return `${stripCustomAgentFooter(body.slice(0, start))}${body.slice(end + GITHUB_AGENT_PROMPT_END.length)}`;
}

export function isRevuMarkerBody(body: string): boolean {
  const lines = body.split(/\r?\n/);
  const meaningful = lines.map((line, index) => ({ line, index })).filter(({ line }) => line.trim() !== "");
  const marker = meaningful.find(({ line }) => REVU_MARKER.test(line));
  if (!marker) return false;
  const kind = marker.line.match(/revu:([^ >]+)/i)?.[1]?.toLowerCase();
  return kind === "summary" || kind === "ack"
    ? marker.index === meaningful[0]?.index
    : marker.index === meaningful.at(-1)?.index;
}

export function truncateGithubCommentBody(body: string, suffix: string): string {
  if (Buffer.byteLength(body, "utf8") <= GITHUB_COMMENT_BODY_LIMIT) return body;
  const encoder = new TextEncoder();
  let out = "";
  let bytes = 0;
  const room = GITHUB_COMMENT_BODY_LIMIT - encoder.encode(suffix).length;
  for (const char of body) {
    const size = encoder.encode(char).length;
    if (bytes + size > room) break;
    out += char;
    bytes += size;
  }
  return `${out.trimEnd()}${suffix}`;
}

export function normalizeInlineCommentBody(body: string): string {
  const presentationBody = stripAgentPromptOnly(body);
  const withoutGenerated = stripSuggestionSection(presentationBody);
  if (
    withoutGenerated !== presentationBody &&
    (Buffer.byteLength(body) > GITHUB_COMMENT_BODY_LIMIT ||
      [...body].some((char) => !isGithubCommentChar(char)))
  ) {
    const start = withoutGenerated.match(/\n\n<!-- revu:[^>]* -->\s*$/)?.index;
    if (start !== undefined) {
      const removedUnits = presentationBody.length - withoutGenerated.length;
      return normalizeInlineCommentBody(body.slice(0, start) + body.slice(start + removedUnits));
    }
  }
  const encoder = new TextEncoder();
  let sanitized = "";
  let sanitizedBytes = 0;
  for (const char of body) {
    if (!isGithubCommentChar(char)) continue;
    sanitized += char;
    sanitizedBytes += encoder.encode(char).length;
  }
  const marker = sanitized.match(GITHUB_COMMENT_MARKER)?.[0].trimStart() ?? "";
  const prefix = marker ? sanitized.slice(0, -marker.length).trimEnd() : sanitized;
  const suffix = `${GITHUB_COMMENT_ELLIPSIS}${marker ? `\n\n${marker}` : ""}`;
  if (!sanitized.trim()) return marker || "[revu: empty comment]";
  if (sanitizedBytes <= GITHUB_COMMENT_BODY_LIMIT) return sanitized;
  const withoutPrompt = stripAgentPrompt(sanitized);
  if (withoutPrompt !== sanitized && encoder.encode(withoutPrompt).length <= GITHUB_COMMENT_BODY_LIMIT)
    return withoutPrompt;
  return truncateGithubCommentBody(prefix, suffix);
}

function unfinishedFence(body: string): string {
  let fence: string | undefined;
  for (const line of body.split(/\r\n|[\r\n]/)) {
    const match = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (!match) continue;
    const [, run, tail] = match;
    if (run === undefined || tail === undefined) continue;
    if (!fence) {
      if (run[0] !== "`" || !tail.includes("`")) fence = run;
    } else if (run[0] === fence[0] && run.length >= fence.length && /^\s*$/.test(tail)) fence = undefined;
  }
  return fence ? `${body}\n${fence}` : body;
}

function isGithubCommentChar(char: string): boolean {
  const code = char.charCodeAt(0);
  return code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127);
}
