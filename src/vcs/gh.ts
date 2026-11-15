import { createHash } from "node:crypto";
import { z } from "zod";
import { sanitizedChildEnv } from "../child-env.ts";
import { renderReviewBody } from "../output/review-body.ts";
import { SUMMARY_MARKER } from "../output/summary.ts";
import { isRepoRelativePath } from "../path.ts";
import { runProcess } from "../runner/process.ts";
import { hasScanIssueIdentity } from "../scan/issues.ts";
import type {
  AllReviewThreadsResult,
  CheckRunAnnotation,
  CheckRunAnnotationsResult,
  CollaboratorPermission,
  IssueComment,
  IssueCommentReaction,
  OriginalRefExcerpt,
  PrInfo,
  PrRef,
  ReviewPostOptions,
  ReviewPostResult,
  ReviewThread,
  ReviewThreadsResult,
  ThreadComment,
  VcsIssue,
  VcsIssueCreate,
  VcsIssueListResult,
  VcsIssueUpdate,
  VcsProvider,
  VcsWriteOptions,
} from "./provider.ts";
import { VcsWriteNotDispatched, normalizeInlineCommentBody, stripAgentPrompt } from "./provider.ts";

const LIMIT = 8_000;
const GIT_DATA_LIMIT = 1_048_576;
const TIMEOUT_MS = 30_000;
const BODY_LIMIT = 60_000;
const THREAD_PAGE_LIMIT = 5;
const TOTAL_THREAD_LIMIT = 400;
const TOTAL_COMMENT_LIMIT = 1_000;
const EXCERPT_LIMIT = 12_000;
const TOTAL_ISSUE_ITEM_LIMIT = 2_000;
const ISSUE_PAGE_SIZE = 100;
// GitHub issue listings include pull requests; cap retained issue DTOs to prevent unbounded scans.
const TOTAL_ISSUE_LIMIT = 1_000;
const MANAGED_ISSUE_START = "<!-- revu:managed:start -->";
const ISSUE_RESPONSE_LIMIT = 1_000_000;
const ownerSchema = z.object({ login: z.string().min(1) });
const prSchema = z.object({
  number: z.number().int().positive(),
  baseRefName: z.string().min(1),
  baseRefOid: z.string().regex(/^[0-9a-f]{40}$/i),
  headRefName: z.string().min(1),
  headRefOid: z.string().regex(/^[0-9a-f]{40}$/i),
  author: ownerSchema,
  state: z.enum(["OPEN", "CLOSED", "MERGED"]).optional(),
  isDraft: z.boolean().optional(),
  headRepository: z.unknown().optional(),
  headRepositoryOwner: z.unknown().optional(),
  isCrossRepository: z.boolean().optional(),
});

const THREADS_QUERY = /* GraphQL */ `
  query RevuReviewThreads($owner: String!, $name: String!, $number: Int!, $after: String) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        reviewThreads(first: 100, after: $after) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            id
            isResolved
            viewerCanResolve
            path
            line
            startLine
            comments(first: 100) {
              pageInfo {
                hasNextPage
                endCursor
              }
              nodes {
                id
                body
                createdAt
                path
                originalLine
                originalStartLine
                originalCommit {
                  oid
                }
                author {
                  __typename
                  login
                }
              }
            }
          }
        }
      }
    }
  }
`;

export const ALL_THREADS_QUERY = /* GraphQL */ `
  query RevuAllReviewThreads($owner: String!, $name: String!, $number: Int!, $after: String) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        headRefOid baseRefOid
        reviewThreads(first: 100, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id isResolved isOutdated path line startLine diffSide originalLine originalStartLine
            comments(first: 1) { nodes { id body isMinimized author { __typename login } originalCommit { oid } } }
          }
        }
      }
    }
  }
`;
const REPLY_MUTATION =
  "mutation($threadId:ID!,$body:String!,$clientMutationId:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$threadId,body:$body,clientMutationId:$clientMutationId}){clientMutationId}}";
const RESOLVE_MUTATION =
  "mutation($threadId:ID!,$clientMutationId:String!){resolveReviewThread(input:{threadId:$threadId,clientMutationId:$clientMutationId}){clientMutationId thread{isResolved}}}";

export interface GhVcsProviderOptions {
  tokenForRepo?: (repo: string) => Promise<string>;
  defaultRepo?: string;
  currentUser?: string | (() => Promise<string>);
  timeoutMs?: number;
}

export class GhVcsProvider implements VcsProvider {
  readonly name = "gh";
  private user?: string;
  private readonly defaultRepo: string | undefined;
  constructor(
    readonly bin = "gh",
    private readonly options: GhVcsProviderOptions = {},
  ) {
    this.defaultRepo = options.defaultRepo ? normalizeRepo(options.defaultRepo) : undefined;
  }
  async prInfo(ref: PrRef): Promise<PrInfo> {
    const raw = await this.gh(
      [
        "pr",
        "view",
        String(ref.number),
        "--repo",
        normalizeRepo(ref.repo),
        "--json",
        "number,baseRefName,baseRefOid,headRefName,headRefOid,author,headRepository,headRepositoryOwner,isCrossRepository,isDraft,state",
      ],
      false,
      undefined,
      undefined,
      normalizeRepo(ref.repo),
    );
    return toPrInfo(normalizeRepo(ref.repo), JSON.parse(raw));
  }
  async createRef(repoInput: string, branch: string, shaInput: string, options?: VcsWriteOptions) {
    const repo = normalizeRepo(repoInput);
    const sha = validSha(shaInput);
    const ref = `refs/heads/${validBranch(branch)}`;
    try {
      const actual = parseRef(
        await this.gh(
          ["api", `repos/${repo}/git/refs`, "--method", "POST", "--input", "-"],
          true,
          undefined,
          JSON.stringify({ ref, sha }),
          repo,
          options,
        ),
        ref,
      );
      if (actual !== sha) throw new Error(`branch ref conflict: ${ref} points to ${actual}`);
      return { status: "created" as const, sha };
    } catch (error) {
      if (
        error instanceof VcsWriteNotDispatched ||
        !/\b(?:409|422)\b/.test(message(error)) ||
        !/already exists/i.test(message(error))
      )
        throw error;
      const actual = parseRef(
        await this.gh(
          ["api", `repos/${repo}/git/ref/heads/${branch}`, "--method", "GET"],
          true,
          undefined,
          undefined,
          repo,
        ),
        ref,
      );
      if (actual !== sha) throw new Error(`branch ref conflict: ${ref} points to ${actual}`);
      return { status: "exists" as const, sha };
    }
  }
  async createCommitFromFiles(options: import("./provider.ts").CreateCommitFromFilesOptions) {
    const repo = normalizeRepo(options.repo);
    const parent = validSha(options.parent_sha);
    if (!options.files.length || !options.message.trim()) throw new Error("invalid commit input");
    const identity = options.author;
    if (
      !identity?.name ||
      !/^\S+@\S+$/.test(identity.email) ||
      !/^\d{4}-\d{2}-\d{2}T.*Z$/.test(identity.date)
    )
      throw new Error("invalid commit author");
    const parentValue = parseGit(
      await this.gh(
        ["api", `repos/${repo}/git/commits/${parent}`, "--method", "GET"],
        true,
        undefined,
        undefined,
        repo,
      ),
    );
    const base_tree_sha = z
      .object({ sha: z.string(), tree: z.object({ sha: z.string() }) })
      .parse(parentValue);
    if (base_tree_sha.sha !== parent || !/^[0-9a-f]{40}$/.test(base_tree_sha.tree.sha))
      throw new Error("gh parent malformed response");
    const tree = [];
    const paths = new Set<string>();
    for (const file of options.files) {
      validPath(file.path);
      if (paths.has(file.path) || !["100644", "100755"].includes(file.mode) || !isUtf8(file.text))
        throw new Error("invalid commit file");
      paths.add(file.path);
      const sha = objectSha(
        await this.gh(
          ["api", `repos/${repo}/git/blobs`, "--method", "POST", "--input", "-"],
          true,
          undefined,
          JSON.stringify({ content: file.text, encoding: "utf-8" }),
          repo,
        ),
        "blob",
      );
      if (sha !== blobSha(file.text)) throw new Error(`gh blob SHA mismatch for ${file.path}`);
      tree.push({ path: file.path, mode: file.mode, type: "blob", sha });
    }
    const tree_sha = objectSha(
      await this.gh(
        ["api", `repos/${repo}/git/trees`, "--method", "POST", "--input", "-"],
        true,
        undefined,
        JSON.stringify({ base_tree: base_tree_sha.tree.sha, tree }),
        repo,
      ),
      "tree",
    );
    const commit_sha = parseCommit(
      await this.gh(
        ["api", `repos/${repo}/git/commits`, "--method", "POST", "--input", "-"],
        true,
        undefined,
        JSON.stringify({
          message: options.message,
          tree: tree_sha,
          parents: [parent],
          author: identity,
          committer: identity,
        }),
        repo,
      ),
      tree_sha,
      parent,
      identity,
    );
    return { commit_sha, tree_sha, base_tree_sha: base_tree_sha.tree.sha, blob_count: tree.length };
  }
  async compareCommits(repoInput: string, parentInput: string, commitInput: string) {
    const repo = normalizeRepo(repoInput);
    const parent = validSha(parentInput);
    const commit = validSha(commitInput);
    return parseCompare(
      await this.gh(
        ["api", `repos/${repo}/compare/${parent}...${commit}`, "--method", "GET"],
        true,
        undefined,
        undefined,
        repo,
      ),
      parent,
      commit,
    );
  }
  async prDiff(ref: PrRef): Promise<string> {
    return this.gh(
      ["pr", "diff", String(ref.number), "--patch", "--repo", normalizeRepo(ref.repo)],
      false,
      undefined,
      undefined,
      normalizeRepo(ref.repo),
    );
  }
  async checkoutWorktree(ref: PrRef, destination: string, repoPath: string): Promise<void> {
    await this.gh(
      [
        "pr",
        "checkout",
        String(ref.number),
        "--repo",
        normalizeRepo(ref.repo),
        "--detach",
        "--worktree",
        destination,
      ],
      true,
      repoPath,
      undefined,
      normalizeRepo(ref.repo),
    );
  }
  async listOpenPrs(repo: string, author?: string): Promise<PrInfo[]> {
    const args = [
      "pr",
      "list",
      "--state",
      "open",
      "--repo",
      normalizeRepo(repo),
      "--json",
      "number,baseRefName,baseRefOid,headRefName,headRefOid,author,headRepository,headRepositoryOwner,isCrossRepository,isDraft,state",
    ];
    if (author) args.push("--author", author);
    return z
      .array(z.unknown())
      .parse(JSON.parse(await this.gh(args, true, undefined, undefined, normalizeRepo(repo))))
      .map((item) => toPrInfo(normalizeRepo(repo), item));
  }
  async currentPrNumber(repoPath: string): Promise<number> {
    const raw = await this.gh(
      ["pr", "view", "--json", "number", "--jq", ".number"],
      false,
      repoPath,
      undefined,
      this.repoForApp(),
    );
    const number = Number(raw.trim());
    if (!Number.isInteger(number) || number <= 0)
      throw new Error("current branch is not associated with a PR");
    return number;
  }
  async check(): Promise<{ ok: boolean; detail: string }> {
    try {
      await this.gh(["--version"]);
      if (!this.appMode()) await this.gh(["auth", "status"]);
      return { ok: true, detail: this.appMode() ? "gh transport ok" : "gh ok" };
    } catch (error) {
      return { ok: false, detail: message(error) };
    }
  }
  async currentUser(): Promise<string> {
    if (this.user) return this.user;
    if (this.appMode()) {
      const user =
        typeof this.options.currentUser === "function"
          ? await this.options.currentUser()
          : this.options.currentUser;
      if (!user?.trim()) throw new Error("GitHub App current user identity is not configured");
      this.user = user.trim();
      return this.user;
    }
    const login = await this.gh(["api", "user", "--jq", ".login"]);
    if (!login.trim()) throw new Error("gh current user login is empty");
    this.user = login.trim();
    return this.user;
  }
  async postReview(ref: PrRef, opts: ReviewPostOptions): Promise<ReviewPostResult> {
    const repo = normalizeRepo(ref.repo);
    this.validatePostOptions(opts);
    const normalizedComments = opts.comments.filter(isValidInlineComment).map((comment) => ({
      ...comment,
      body: normalizeInlineCommentBody(comment.body),
    }));
    const skippedComments = opts.comments.filter((comment) => !isValidInlineComment(comment));
    const summaryMarkdown = appendSkippedInlineComments(opts.summaryMarkdown, skippedComments);
    validateBody(summaryMarkdown);
    const summaryId = await this.resolveSummaryId(repo, ref.number);
    if (normalizedComments.length === 0) {
      return {
        commentIds: {},
        summaryId: await this.writeSummary(repo, ref.number, summaryMarkdown, summaryId, opts),
      };
    }
    const reviewPayload = {
      commit_id: opts.commitId,
      event: opts.event,
      body: renderReviewBody({
        ref: { repo, number: ref.number },
        commitId: opts.commitId,
        ...(opts.reviewBody ? { context: opts.reviewBody.context } : {}),
        comments: normalizedComments,
        findings: opts.reviewBody?.findings ?? [],
      }),
      comments: normalizedComments.map((comment) => ({
        path: comment.path,
        ...(comment.end_line === undefined
          ? { line: comment.line, side: "RIGHT" }
          : { start_line: comment.line, start_side: "RIGHT", line: comment.end_line, side: "RIGHT" }),
        body: comment.body,
      })),
    };
    const created = JSON.parse(
      await this.gh(
        ["api", `repos/${repo}/pulls/${ref.number}/reviews`, "--method", "POST", "--input", "-"],
        true,
        undefined,
        JSON.stringify(reviewPayload),
        repo,
        opts,
      ),
    );
    const reviewId = String(z.object({ id: z.union([z.string(), z.number()]) }).parse(created).id);
    try {
      const comments = parseGhSlurp(
        await this.gh(
          ["api", `repos/${repo}/pulls/${ref.number}/reviews/${reviewId}/comments`, "--paginate", "--slurp"],
          true,
          undefined,
          undefined,
          repo,
        ),
      );
      const commentIds = mapCommentIds(
        normalizedComments.map((comment) => comment.fingerprint),
        comments,
      );
      const finalSummaryId = await this.writeSummary(repo, ref.number, summaryMarkdown, summaryId, opts);
      return { commentIds, summaryId: finalSummaryId, reviewId };
    } catch (error) {
      throw new Error(
        `partial GitHub mutation: review/comments may already exist and state remains unadvanced: ${message(error)}`,
      );
    }
  }
  async listThreads(ref: PrRef): Promise<ReviewThreadsResult> {
    const [owner, name] = splitRepo(ref.repo);
    const notes = new Notes();
    const threads: ReviewThread[] = [];
    let after: string | null = null;
    let commentsSeen = 0;
    let capped = false;
    for (let page = 0; page < THREAD_PAGE_LIMIT && !capped; page++) {
      const root = JSON.parse(
        await this.graphql(normalizeRepo(ref.repo), THREADS_QUERY, {
          owner,
          name,
          number: ref.number,
          after,
        }),
      );
      const conn = root?.data?.repository?.pullRequest?.reviewThreads;
      if (!conn || !Array.isArray(conn.nodes)) throw new Error("gh listThreads malformed response");
      for (const node of conn.nodes) {
        if (!node || threads.length >= TOTAL_THREAD_LIMIT) {
          notes.add("thread cap reached");
          capped = true;
          break;
        }
        const comments = await this.threadComments(node, notes);
        commentsSeen += comments.length;
        if (commentsSeen > TOTAL_COMMENT_LIMIT) {
          notes.add("comment cap reached");
          capped = true;
          break;
        }
        const fingerprint = comments.map((c) => extractFingerprint(c.body)).find(Boolean);
        if (!fingerprint) continue;
        threads.push({
          id: String(node.id),
          fingerprint,
          file: String(node.path || comments[0]?.path || ""),
          line: Number(
            node.startLine ??
              node.line ??
              comments[0]?.original_start_line ??
              comments[0]?.original_line ??
              0,
          ),
          resolved: Boolean(node.isResolved),
          viewer_can_resolve: typeof node.viewerCanResolve === "boolean" ? node.viewerCanResolve : undefined,
          comments,
        });
      }
      if (capped || !conn.pageInfo?.hasNextPage) break;
      after = conn.pageInfo.endCursor ?? null;
      if (page === THREAD_PAGE_LIMIT - 1) notes.add("thread page cap reached");
    }
    return { status: notes.items.length ? "partial" : "ok", threads, notes: notes.items };
  }
  async listAllThreads(ref: PrRef, options: { signal?: AbortSignal } = {}): Promise<AllReviewThreadsResult> {
    const repo = normalizeRepo(ref.repo);
    const [owner, name] = splitRepo(repo);
    const reasons: string[] = [];
    const threads: AllReviewThreadsResult["threads"] = [];
    const cursors = new Set<string>();
    let after: string | null = null;
    let head: string | null = null;
    let base: string | null = null;
    let capped = false;
    for (let page = 0; page < 100; page++) {
      if (options.signal?.aborted) {
        reasons.push("aborted");
        break;
      }
      let root: unknown;
      try {
        root = JSON.parse(
          await this.graphql(repo, ALL_THREADS_QUERY, { owner, name, number: ref.number, after }),
        );
      } catch {
        reasons.push("api error");
        break;
      }
      const pr = (root as { data?: { repository?: { pullRequest?: AllThreadsPullRequest } } })?.data
        ?.repository?.pullRequest;
      const conn = pr?.reviewThreads;
      if (!pr || !conn || !Array.isArray(conn.nodes) || !isSha(pr.headRefOid) || !isSha(pr.baseRefOid)) {
        reasons.push("malformed response");
        break;
      }
      if (head === null) {
        head = pr.headRefOid.toLowerCase();
        base = pr.baseRefOid.toLowerCase();
      } else if (head !== pr.headRefOid.toLowerCase()) {
        reasons.push("head changed");
        break;
      } else if (base !== pr.baseRefOid.toLowerCase()) {
        reasons.push("base changed");
        break;
      }
      for (const raw of conn.nodes) {
        if (!raw || typeof raw !== "object") {
          reasons.push("malformed node");
          continue;
        }
        const node = raw as AllThreadsNode;
        // originalCommit belongs to the root PullRequestReviewComment.
        if (typeof node.id !== "string") {
          reasons.push("malformed node");
          continue;
        }
        const comment = node.comments?.nodes?.[0];
        if (comment?.originalCommit?.oid !== undefined && !isSha(comment.originalCommit.oid)) {
          reasons.push("malformed node");
          continue;
        }
        const rootComment =
          comment && typeof comment.id === "string" && typeof comment.body === "string"
            ? {
                id: comment.id,
                body: stripAgentPrompt(comment.body).slice(0, 16_384),
                author: typeof comment.author?.login === "string" ? comment.author.login : "",
                author_type: typeof comment.author?.__typename === "string" ? comment.author.__typename : "",
              }
            : null;
        const fp =
          comment && typeof comment.body === "string" ? (extractFingerprint(comment.body) ?? null) : null;
        threads.push({
          id: node.id,
          root: rootComment,
          file: typeof node.path === "string" ? node.path : null,
          line:
            typeof node.line === "number" && Number.isInteger(node.line) && node.line > 0 ? node.line : null,
          side: node.diffSide === "LEFT" || node.diffSide === "RIGHT" ? node.diffSide : null,
          original_line:
            typeof node.originalLine === "number" &&
            Number.isInteger(node.originalLine) &&
            node.originalLine > 0
              ? node.originalLine
              : null,
          ...(node.startLine === undefined ? {} : { start_line: positiveLine(node.startLine) }),
          ...(node.originalStartLine === undefined
            ? {}
            : { original_start_line: positiveLine(node.originalStartLine) }),
          original_commit:
            typeof comment?.originalCommit?.oid === "string"
              ? comment.originalCommit.oid.toLowerCase()
              : null,
          resolved: node.isResolved === true,
          outdated: node.isOutdated === true,
          minimized: comment?.isMinimized === true,
          fingerprint: fp,
        });
        if (threads.length >= TOTAL_THREAD_LIMIT) {
          reasons.push("thread cap reached");
          capped = true;
          break;
        }
      }
      if (capped) break;
      const { hasNextPage, endCursor } = conn.pageInfo ?? {};
      if (typeof hasNextPage !== "boolean") {
        reasons.push("missing cursor");
        break;
      }
      if (!hasNextPage) break;
      if (typeof endCursor !== "string" || !endCursor) {
        reasons.push("missing cursor");
        break;
      }
      if (cursors.has(endCursor)) {
        reasons.push("repeated cursor");
        break;
      }
      cursors.add(endCursor);
      after = endCursor;
      if (page === 99) reasons.push("page cap reached");
    }
    if (reasons.length === 0) {
      try {
        const observed = JSON.parse(
          await this.graphql(repo, ALL_THREADS_QUERY, { owner, name, number: ref.number, after: null }),
        );
        const finalHead = observed?.data?.repository?.pullRequest?.headRefOid;
        const finalBase = observed?.data?.repository?.pullRequest?.baseRefOid;
        if (!isSha(finalHead) || !isSha(finalBase)) reasons.push("malformed response");
        else if (finalHead.toLowerCase() !== head) reasons.push("head changed");
        else if (finalBase.toLowerCase() !== base) reasons.push("base changed");
      } catch {
        reasons.push("api error");
      }
    }
    return {
      complete: reasons.length === 0,
      reasons,
      repo,
      pr: ref.number,
      head_sha: head,
      base_sha: base,
      threads,
    };
  }
  async reply(ref: PrRef, threadId: string, body: string, options?: VcsWriteOptions): Promise<void> {
    validateProviderId(threadId, "thread_id");
    validateBody(body);
    await this.graphql(
      normalizeRepo(ref.repo),
      REPLY_MUTATION,
      {
        threadId,
        body,
        clientMutationId: mutationId("reply", threadId, body),
      },
      options,
    );
  }
  async resolveThread(ref: PrRef, threadId: string, options?: VcsWriteOptions): Promise<void> {
    validateProviderId(threadId, "thread_id");
    const raw = JSON.parse(
      await this.graphql(
        normalizeRepo(ref.repo),
        RESOLVE_MUTATION,
        {
          threadId,
          clientMutationId: mutationId("resolve", threadId, ""),
        },
        options,
      ),
    );
    if (raw?.data?.resolveReviewThread?.thread?.isResolved !== true)
      throw new Error("gh resolveThread response did not confirm resolution");
  }
  async collaboratorPermission(ref: PrRef, login: string): Promise<CollaboratorPermission> {
    const repo = normalizeRepo(ref.repo);
    validateLogin(login);
    const permission = (
      JSON.parse(
        await this.gh(
          ["api", `repos/${repo}/collaborators/${login}/permission`],
          true,
          undefined,
          undefined,
          repo,
        ),
      ) as {
        permission?: unknown;
      }
    ).permission;
    if (!isPermission(permission)) throw new Error("gh collaboratorPermission malformed response");
    return permission;
  }
  async listIssueComments(
    ref: PrRef,
    options: { since?: string; signal?: AbortSignal } = {},
  ): Promise<IssueComment[]> {
    if (options.signal?.aborted) throw options.signal.reason ?? new Error("aborted");
    const repo = normalizeRepo(ref.repo);
    const args = [
      "api",
      "--method",
      "GET",
      `repos/${repo}/issues/${ref.number}/comments`,
      "--paginate",
      "--slurp",
      "-f",
      "per_page=100",
    ];
    if (options.since) {
      if (!Number.isFinite(Date.parse(options.since))) throw new Error("invalid since");
      args.push("-f", `since=${options.since}`);
    }
    const value = JSON.parse(await this.gh(args, true, undefined, undefined, repo));
    const pages = Array.isArray(value) && Array.isArray(value[0]) ? value : [value];
    const comments = z.array(issueCommentSchema).parse(pages.flat()).map(toIssueComment);
    return comments;
  }
  async listIssues(repo: string): Promise<VcsIssueListResult> {
    const cleanRepo = normalizeRepo(repo);
    const issues = new Map<number, VcsIssue>();
    let unrelated = 0;
    let complete = false;
    for (let page = 1; page <= TOTAL_ISSUE_ITEM_LIMIT / ISSUE_PAGE_SIZE + 1; page++) {
      const raw = await this.gh(
        [
          "api",
          "--method",
          "GET",
          `repos/${cleanRepo}/issues?state=all&per_page=${ISSUE_PAGE_SIZE}&page=${page}`,
        ],
        true,
        undefined,
        undefined,
        cleanRepo,
      );
      if (Buffer.byteLength(raw, "utf8") > ISSUE_RESPONSE_LIMIT) return { issues: [], complete: false };
      const items = parseIssuePages(raw);
      if (items.length > ISSUE_PAGE_SIZE) throw new Error("invalid issue page");
      if (page > TOTAL_ISSUE_ITEM_LIMIT / ISSUE_PAGE_SIZE) {
        complete = items.length === 0;
        break;
      }
      for (const item of items) {
        if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("invalid issue item");
        const pullRequest = "pull_request" in item ? item.pull_request : undefined;
        if (pullRequest !== undefined && pullRequest !== null) {
          if (typeof pullRequest !== "object" || Array.isArray(pullRequest))
            throw new Error("invalid issue pull_request");
          continue;
        }
        const issue = toVcsIssue(issueSchema.parse(item));
        const retained = issue.body.includes(MANAGED_ISSUE_START) || hasScanIssueIdentity(issue.body);
        const existing = issues.get(issue.number);
        if (retained || (!existing && unrelated < TOTAL_ISSUE_LIMIT)) {
          if (!existing && !retained) unrelated++;
          issues.set(issue.number, issue);
        }
      }
      if (items.length < ISSUE_PAGE_SIZE) {
        complete = true;
        break;
      }
    }
    return { issues: [...issues.values()].sort((left, right) => left.number - right.number), complete };
  }
  async createIssue(repo: string, issue: VcsIssueCreate): Promise<VcsIssue> {
    const cleanRepo = normalizeRepo(repo);
    validateIssueTitle(issue.title);
    if (issue.body !== undefined) validateIssueBody(issue.body);
    const args = ["api", `repos/${cleanRepo}/issues`, "--method", "POST", "-f", `title=${issue.title}`];
    if (issue.body !== undefined) args.push("-f", `body=${issue.body}`);
    return toVcsIssue(
      issueSchema.parse(JSON.parse(await this.gh(args, true, undefined, undefined, cleanRepo))),
    );
  }
  async updateIssue(repo: string, number: number, patch: VcsIssueUpdate): Promise<VcsIssue> {
    const cleanRepo = normalizeRepo(repo);
    if (!Number.isInteger(number) || number <= 0) throw new Error("invalid issue number");
    validateIssuePatch(patch);
    const args = ["api", `repos/${cleanRepo}/issues/${number}`, "--method", "PATCH"];
    if (patch.title !== undefined) args.push("-f", `title=${patch.title}`);
    if (patch.body !== undefined) args.push("-f", `body=${patch.body}`);
    if (patch.state !== undefined) args.push("-f", `state=${patch.state}`);
    if (patch.state_reason !== undefined) args.push("-f", `state_reason=${patch.state_reason}`);
    return toVcsIssue(
      issueSchema.parse(JSON.parse(await this.gh(args, true, undefined, undefined, cleanRepo))),
    );
  }
  async postIssueComment(ref: PrRef, body: string, options?: VcsWriteOptions): Promise<IssueComment> {
    const repo = normalizeRepo(ref.repo);
    validateBody(body);
    return toIssueComment(
      issueCommentSchema.parse(
        JSON.parse(
          await this.gh(
            ["api", `repos/${repo}/issues/${ref.number}/comments`, "--method", "POST", "--input", "-"],
            true,
            undefined,
            JSON.stringify({ body }),
            repo,
            options,
          ),
        ),
      ),
    );
  }
  async getIssueComment(ref: PrRef, commentId: string): Promise<IssueComment | null> {
    const repo = normalizeRepo(ref.repo);
    validateProviderId(commentId, "comment_id");
    try {
      return toIssueComment(
        issueCommentSchema.parse(
          JSON.parse(
            await this.gh(
              ["api", "--method", "GET", `repos/${repo}/issues/comments/${commentId}`],
              true,
              undefined,
              undefined,
              repo,
            ),
          ),
        ),
      );
    } catch (error) {
      if (/\bHTTP 404\b/.test(error instanceof Error ? error.message : String(error))) return null;
      throw error;
    }
  }
  async listIssueCommentReactions(
    ref: PrRef,
    commentId: string,
    options: { content: IssueCommentReaction },
  ): Promise<{ id: string; user: { login: string } }[]> {
    const repo = normalizeRepo(ref.repo);
    validateProviderId(commentId, "comment_id");
    if (!["eyes", "+1", "confused"].includes(options.content)) throw new Error("invalid reaction");
    const out: { id: string; user: { login: string } }[] = [];
    // Ten bounded pages avoid an unbounded --paginate response while covering 100 items.
    for (let page = 1; page <= 10 && out.length < 100; page++) {
      const value = JSON.parse(
        await this.gh(
          [
            "api",
            "--method",
            "GET",
            `repos/${repo}/issues/comments/${commentId}/reactions`,
            "-f",
            "per_page=10",
            "-f",
            `page=${page}`,
            "-f",
            `content=${options.content}`,
          ],
          true,
          undefined,
          undefined,
          repo,
        ),
      );
      const items = z
        .array(
          z.object({
            id: z.union([z.string(), z.number()]),
            user: z.object({ login: z.string().min(1) }),
            content: z.literal(options.content),
          }),
        )
        .max(10)
        .parse(value);
      for (const item of items) {
        const id = String(item.id);
        validateProviderId(id, "reaction_id");
        out.push({ id, user: item.user });
      }
      if (items.length < 10) break;
    }
    return out;
  }
  async deleteIssueCommentReaction(
    ref: PrRef,
    commentId: string,
    reactionId: string,
    options?: VcsWriteOptions,
  ): Promise<"deleted" | "missing"> {
    const repo = normalizeRepo(ref.repo);
    validateProviderId(commentId, "comment_id");
    validateProviderId(reactionId, "reaction_id");
    try {
      await this.gh(
        ["api", `repos/${repo}/issues/comments/${commentId}/reactions/${reactionId}`, "--method", "DELETE"],
        true,
        undefined,
        undefined,
        repo,
        options,
      );
      return "deleted";
    } catch (error) {
      if (
        !(error instanceof VcsWriteNotDispatched) &&
        /\bHTTP 404\b/.test(error instanceof Error ? error.message : String(error))
      )
        return "missing";
      throw error;
    }
  }
  async addIssueCommentReaction(
    ref: PrRef,
    commentId: string,
    reaction: IssueCommentReaction,
    options?: VcsWriteOptions,
  ): Promise<{ id: string } | undefined> {
    const repo = normalizeRepo(ref.repo);
    validateProviderId(commentId, "comment_id");
    if (!["eyes", "+1", "confused"].includes(reaction)) throw new Error("invalid reaction");
    const raw = await this.gh(
      ["api", `repos/${repo}/issues/comments/${commentId}/reactions`, "--method", "POST", "--input", "-"],
      true,
      undefined,
      JSON.stringify({ content: reaction }),
      repo,
      options,
    );
    const value = z.object({ id: z.union([z.string(), z.number()]).optional() }).parse(JSON.parse(raw));
    if (value.id === undefined) return undefined;
    const id = String(value.id);
    validateProviderId(id, "reaction_id");
    return { id };
  }
  async originalRefExcerpt(
    ref: PrRef,
    opts: { sha: string; path: string; original_line: number; repoPath?: string; radius?: number },
  ): Promise<OriginalRefExcerpt> {
    const repo = normalizeRepo(ref.repo);
    validateSha(opts.sha);
    validatePath(opts.path);
    if (!Number.isInteger(opts.original_line) || opts.original_line <= 0)
      throw new Error("invalid original_line");
    const radius = Math.max(0, Math.min(opts.radius ?? 3, 20));
    let raw: string;
    try {
      raw = opts.repoPath
        ? await gitShow(opts.repoPath, opts.sha, opts.path)
        : await this.ghRaw(repo, opts.sha, opts.path);
    } catch {
      try {
        raw = await this.ghRaw(repo, opts.sha, opts.path);
      } catch (error) {
        return emptyExcerpt(opts, "error", message(error));
      }
    }
    return excerpt(opts, raw, radius);
  }
  async checkRunAnnotations(
    repo: string,
    sha: string,
    checkName: string,
  ): Promise<CheckRunAnnotationsResult> {
    const cleanRepo = normalizeRepo(repo);
    validateSha(sha);
    const listed = JSON.parse(
      await this.gh(
        ["api", `repos/${cleanRepo}/commits/${sha}/check-runs`, "-f", `check_name=${checkName}`],
        true,
        undefined,
        undefined,
        cleanRepo,
      ),
    );
    const runs = checkRuns(listed).filter((run) => run.name === checkName);
    if (runs.length === 0) return { status: "missing", annotations: [] };
    if (runs.some((run) => run.status !== "completed")) return { status: "pending", annotations: [] };
    const expected = runs.reduce((total, run) => total + run.annotations_count, 0);
    const pages = await Promise.all(
      runs.map((run) =>
        this.gh(
          ["api", `repos/${cleanRepo}/check-runs/${run.id}/annotations`, "--paginate", "--slurp"],
          true,
          undefined,
          undefined,
          cleanRepo,
        ),
      ),
    );
    const annotations = pages.flatMap((page) => parseAnnotationSlurp(page));
    return {
      status:
        annotations.length === expected &&
        runs.every((run) => ["success", "neutral", "skipped"].includes(run.conclusion))
          ? "ok"
          : "failed",
      annotations,
    };
  }
  async downloadArtifact(
    repo: string,
    sha: string,
    name: string,
    dest: string,
  ): Promise<"ok" | "pending" | "missing"> {
    const cleanRepo = normalizeRepo(repo);
    validateSha(sha);
    const runs = workflowRuns(
      JSON.parse(
        await this.gh(
          ["api", `repos/${cleanRepo}/actions/runs?head_sha=${sha}`],
          true,
          undefined,
          undefined,
          cleanRepo,
        ),
      ),
    ).filter((item) => item.head_sha.toLowerCase() === sha.toLowerCase());
    if (runs.length === 0) return "pending";
    let missing = false;
    for (const run of runs) {
      const result = await runProcess(
        [this.bin, "run", "download", String(run.id), "-R", cleanRepo, "-n", name, "-D", dest],
        { env: await this.authEnv(cleanRepo), timeoutMs: TIMEOUT_MS, maxBytes: LIMIT },
      );
      if (result.exitCode === 0) return "ok";
      if (/not found|no artifact|no valid artifacts found/i.test(result.stderr + result.stdout))
        missing = true;
      else return "pending";
    }
    return missing ? "missing" : "pending";
  }
  private async threadComments(node: GqlThreadNode, notes: Notes): Promise<ThreadComment[]> {
    const out: ThreadComment[] = [];
    const seen = new Set<string>();
    // Initial thread payload is bounded to 100 comments; never fan out per thread.
    pushComments(out, seen, node.comments?.nodes, notes);
    if (node.comments?.pageInfo?.hasNextPage) notes.add("comment page cap reached");
    return out;
  }
  private graphql(
    repo: string,
    query: string,
    variables: Record<string, unknown>,
    options?: VcsWriteOptions,
  ): Promise<string> {
    return this.gh(
      ["api", "graphql", "--input", "-"],
      true,
      undefined,
      JSON.stringify({ query, variables }),
      repo,
      options,
    );
  }
  private ghRaw(repo: string, sha: string, path: string): Promise<string> {
    return this.gh(
      [
        "api",
        `repos/${repo}/contents/${path}`,
        "-H",
        "Accept: application/vnd.github.raw",
        "--method",
        "GET",
        "-f",
        `ref=${sha}`,
      ],
      false,
      undefined,
      undefined,
      repo,
    );
  }
  private validatePostOptions(opts: ReviewPostOptions): void {
    if (opts.event !== "COMMENT" && opts.event !== "REQUEST_CHANGES")
      throw new Error(`unsupported review event: ${String(opts.event)}`);
    validateProviderId(opts.commitId, "commit_id");
    if (opts.existingSummaryId) validateProviderId(opts.existingSummaryId, "summary_comment_id");
    validateBody(opts.summaryMarkdown);
    for (const comment of opts.comments) validateProviderId(comment.fingerprint, "fingerprint");
  }
  private async resolveSummaryId(repo: string, pr: number): Promise<string | undefined> {
    const found = await this.findSummaryIds(repo, pr);
    if (found.length > 1) throw new Error("multiple revu summary comments found");
    return found[0];
  }
  private async findSummaryIds(repo: string, pr: number): Promise<string[]> {
    const listed = parseGhSlurp(
      await this.gh(
        ["api", `repos/${repo}/issues/${pr}/comments`, "--paginate", "--slurp"],
        true,
        undefined,
        undefined,
        repo,
      ),
    );
    return listed
      .filter((comment) => comment.body.includes(SUMMARY_MARKER))
      .map((comment) => String(comment.id));
  }
  private async writeSummary(
    repo: string,
    pr: number,
    body: string,
    existing?: string,
    options?: VcsWriteOptions,
  ): Promise<string> {
    if (existing) {
      const updated = JSON.parse(
        await this.gh(
          ["api", `repos/${repo}/issues/comments/${existing}`, "--method", "PATCH", "--input", "-"],
          true,
          undefined,
          JSON.stringify({ body }),
          repo,
          options,
        ),
      );
      return String(z.object({ id: z.union([z.string(), z.number()]) }).parse(updated).id);
    }
    const created = JSON.parse(
      await this.gh(
        ["api", `repos/${repo}/issues/${pr}/comments`, "--method", "POST", "--input", "-"],
        true,
        undefined,
        JSON.stringify({ body }),
        repo,
        options,
      ),
    );
    return String(z.object({ id: z.union([z.string(), z.number()]) }).parse(created).id);
  }
  private async gh(
    args: string[],
    trim = true,
    cwd?: string,
    stdin?: string,
    repo?: string,
    options?: VcsWriteOptions,
  ): Promise<string> {
    let token: string | undefined;
    let proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
    const timeoutMs = this.options.timeoutMs ?? TIMEOUT_MS;
    const grouped = process.platform !== "win32";
    try {
      token = repo ? await this.token(repo) : undefined;
      const env = await this.authEnv(repo, token);
      // No await may separate this live lifecycle fence from transport dispatch.
      options?.signal?.throwIfAborted();
      options?.beforeWrite?.();
      options?.signal?.throwIfAborted();
      proc = Bun.spawn([this.bin, ...args], {
        ...(cwd ? { cwd } : {}),
        detached: grouped,
        env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
    } catch (error) {
      // Only this pre-spawn region can prove no request was dispatched. Never
      // wrap timeouts, response parsing, stdin failures or exits after spawn.
      const method = args.indexOf("--method");
      const mutation =
        !!options ||
        (method >= 0 && args[method + 1] !== "GET") ||
        (args.includes("graphql") && /\bmutation\b/.test(stdin ?? ""));
      if (mutation) throw new VcsWriteNotDispatched(error);
      throw error;
    }
    const group =
      grouped && Number.isSafeInteger(proc.pid) && proc.pid > 0 && proc.pid !== process.pid
        ? -proc.pid
        : undefined;
    const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ESRCH";
    const signal = (value: "SIGTERM" | "SIGKILL") => {
      try {
        if (group) process.kill(group, value);
        else if (!grouped) proc.kill(value);
      } catch (error) {
        if (!absent(error)) throw error;
      }
    };
    const groupAlive = () => {
      if (!group) return false;
      try {
        process.kill(group, 0);
        return true;
      } catch (error) {
        if (absent(error)) return false;
        throw error;
      }
    };
    const settle = async (promise: Promise<unknown>, timeout: number) =>
      Promise.race([
        promise.then(
          () => true,
          () => false,
        ),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeout)),
      ]);
    const waitForGroup = async (timeout: number) => {
      const end = Date.now() + timeout;
      while (groupAlive() && Date.now() < end) await Bun.sleep(10);
      return !groupAlive();
    };
    const writeStdin = (async (): Promise<unknown> => {
      try {
        await proc.stdin.write(stdin ?? "");
        await proc.stdin.end();
        return undefined;
      } catch (error) {
        return error;
      }
    })();
    let collected: [string, string, number, unknown] | undefined;
    const collection = Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
      writeStdin,
    ]).then((value) => {
      collected = value;
      return value;
    });
    void collection.catch(() => undefined);
    let timedOut = false;
    let rejectDeadline!: (error: Error) => void;
    const deadline = new Promise<never>((_, reject) => {
      rejectDeadline = reject;
    });
    void deadline.catch(() => undefined);
    const timer = setTimeout(() => {
      timedOut = true;
      rejectDeadline(new Error("gh timed out"));
    }, timeoutMs);
    let operationError: unknown;
    let cleanupError: unknown;
    try {
      const [stdout, stderr, code, stdinError] = await Promise.race([collection, deadline]);
      if (stdinError)
        throw new Error(
          `gh ${args.join(" ")} stdin failed: ${message(stdinError)}: ${redact(stderr || stdout, token)}`,
        );
      if (code !== 0) throw new Error(`gh ${args.join(" ")} failed: ${redact(stderr || stdout, token)}`);
    } catch (error) {
      operationError = error;
    } finally {
      clearTimeout(timer);
      try {
        signal("SIGTERM");
        const gone = group ? await waitForGroup(100) : await settle(proc.exited, 100);
        if (!gone) signal("SIGKILL");
        await settle(proc.exited, 1_000);
        await settle(collection, 1_000);
      } catch (error) {
        cleanupError = error;
      }
    }
    if (timedOut) {
      const [stdout = "", stderr = ""] = collected ?? [];
      throw new Error(`gh timed out after ${timeoutMs}ms: ${redact(stderr || stdout, token)}`);
    }
    if (operationError) throw operationError;
    if (cleanupError) throw cleanupError;
    if (!collected) throw new Error("gh cleanup incomplete");
    return trim ? collected[0].trimEnd() : collected[0];
  }

  private appMode(): boolean {
    return this.options.tokenForRepo !== undefined;
  }

  private repoForApp(): string | undefined {
    if (!this.appMode()) return undefined;
    if (!this.defaultRepo) throw new Error("GitHub App auth requires a repo for gh transport");
    return this.defaultRepo;
  }

  private async token(repo: string | undefined): Promise<string | undefined> {
    if (!this.appMode()) return undefined;
    if (!repo) throw new Error("GitHub App auth requires a repo for gh transport");
    const supplier = this.options.tokenForRepo;
    if (!supplier) return undefined;
    return supplier(normalizeRepo(repo));
  }

  private async authEnv(repo?: string, token?: string): Promise<Record<string, string>> {
    const appMode = this.appMode();
    const env = cleanEnv(!appMode);
    if (!appMode) return env;
    if (!repo) return env;
    const value = token ?? (await this.token(repo));
    if (!value) throw new Error("GitHub App auth token supplier returned empty token");
    env.GH_TOKEN = value;
    env.GITHUB_TOKEN = value;
    return env;
  }
}
const commentSchema = z.object({ id: z.union([z.string(), z.number()]), body: z.string() });
function parseGhSlurp(raw: string): { id: string | number; body: string }[] {
  const value = JSON.parse(raw);
  const pages = Array.isArray(value) && Array.isArray(value[0]) ? value.flat() : value;
  return z.array(commentSchema).parse(pages);
}
const issueCommentSchema = z.object({
  id: z.union([z.string(), z.number()]),
  body: z.string(),
  user: z.object({ login: z.string().min(1), type: z.string().min(1) }),
  author_association: z.string(),
  performed_via_github_app: z.object({ id: z.number().int().positive() }).nullable().optional(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});
const issueSchema = z.object({
  number: z.number().int().positive(),
  title: z.string().min(1).max(256),
  body: z.string().nullable(),
  state: z.enum(["open", "closed"]),
  state_reason: z.enum(["completed", "not_planned", "reopened"]).nullable().optional(),
  html_url: z.string().url().max(2_048),
  updated_at: z.string().datetime(),
});
function parseIssuePages(raw: string): unknown[] {
  return z.array(z.unknown()).parse(JSON.parse(raw));
}
function toVcsIssue(value: z.infer<typeof issueSchema>): VcsIssue {
  validateIssueTitle(value.title);
  if (value.body) validateIssueBody(value.body);
  return {
    number: value.number,
    title: value.title,
    body: value.body ?? "",
    state: value.state,
    ...(value.state_reason ? { state_reason: value.state_reason } : {}),
    html_url: value.html_url,
    updated_at: value.updated_at,
  };
}
function validateIssueTitle(value: string): void {
  if (!value.trim() || Buffer.byteLength(value, "utf8") > 256 || hasControl(value))
    throw new Error("invalid issue title");
}
function validateIssueBody(value: string): void {
  if (!isValidBody(value)) throw new Error("invalid issue body");
}
function validateIssuePatch(patch: VcsIssueUpdate): void {
  if (patch.title !== undefined) validateIssueTitle(patch.title);
  if (patch.body !== undefined) validateIssueBody(patch.body);
  const hasState = patch.state !== undefined;
  const hasReason = patch.state_reason !== undefined;
  if (
    hasState !== hasReason ||
    (hasState && (patch.state !== "closed" || patch.state_reason !== "completed"))
  )
    throw new Error("invalid issue state transition");
  if (patch.title === undefined && patch.body === undefined && !hasState)
    throw new Error("empty issue patch");
}
function toIssueComment(value: z.infer<typeof issueCommentSchema>): IssueComment {
  const id = String(value.id);
  validateProviderId(id, "comment_id");
  return {
    id,
    body: value.body,
    author: { login: value.user.login, type: value.user.type },
    author_association: value.author_association,
    performed_via_github_app: value.performed_via_github_app ?? null,
    created_at: value.created_at,
    updated_at: value.updated_at,
  };
}
function mapCommentIds(
  wanted: string[],
  comments: { id: string | number; body: string }[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const fingerprint of wanted) {
    const matches = comments.filter((comment) => comment.body.includes(`<!-- revu:${fingerprint} -->`));
    if (matches.length !== 1)
      throw new Error(`expected one GitHub comment for ${fingerprint}, got ${matches.length}`);
    out[fingerprint] = String(matches[0]?.id);
  }
  return out;
}
function toPrInfo(baseRepo: string, value: unknown): PrInfo {
  const pr = prSchema.parse(value);
  const repo = normalizeRepo(baseRepo);
  const info = {
    repo,
    number: pr.number,
    base_sha: pr.baseRefOid.toLowerCase(),
    head_sha: pr.headRefOid.toLowerCase(),
    base_ref: pr.baseRefName,
    head_ref: pr.headRefName,
    author: pr.author.login,
    ...(pr.state === undefined ? {} : { state: pr.state }),
    ...(pr.isDraft === undefined ? {} : { is_draft: pr.isDraft }),
  };
  const head = z
    .object({ name: z.string().min(1), nameWithOwner: z.string().optional(), owner: z.unknown().optional() })
    .safeParse(pr.headRepository);
  const owner = ownerSchema.safeParse(pr.headRepositoryOwner);
  if (!head.success || !owner.success || typeof pr.isCrossRepository !== "boolean") return info;
  const head_repo = normalizeRepo(`${owner.data.login}/${head.data.name}`);
  if (head.data.nameWithOwner !== undefined && normalizeRepo(head.data.nameWithOwner) !== head_repo)
    throw new Error("gh PR head repository evidence is inconsistent");
  if (head.data.owner !== undefined && head.data.owner !== null) {
    const nested = ownerSchema.safeParse(head.data.owner);
    if (!nested.success) return info;
    if (nested.data.login.toLowerCase() !== owner.data.login.toLowerCase())
      throw new Error("gh PR head repository owner evidence is inconsistent");
  }
  if (pr.isCrossRepository !== (head_repo !== repo))
    throw new Error("gh PR head repository evidence is inconsistent");
  return { ...info, head_repo, is_cross_repository: pr.isCrossRepository };
}

function validSha(value: string): string {
  if (!/^[0-9a-f]{40}$/.test(value)) throw new Error(`invalid sha: ${value}`);
  return value;
}
function validBranch(value: string): string {
  if (
    !value ||
    value.startsWith("refs/") ||
    value.includes("..") ||
    value.includes("@{") ||
    value.includes("\\")
  )
    throw new Error(`invalid branch: ${value}`);
  return value;
}
function validPath(value: string): void {
  validatePath(value);
}
function parseGit(raw: string): unknown {
  if (Buffer.byteLength(raw, "utf8") > GIT_DATA_LIMIT) throw new Error("gh Git Data response too large");
  return JSON.parse(raw);
}
function objectSha(raw: string, kind: string): string {
  const sha = z.object({ sha: z.string() }).parse(parseGit(raw)).sha;
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`gh ${kind} malformed response`);
  return sha;
}
function parseCommit(
  raw: string,
  tree: string,
  parent: string,
  identity: { name: string; email: string; date: string },
): string {
  const value = z
    .object({
      sha: z.string(),
      tree: z.object({ sha: z.string() }),
      parents: z.array(z.object({ sha: z.string() })),
      author: z.object({ name: z.string(), email: z.string(), date: z.string() }),
      committer: z.object({ name: z.string(), email: z.string(), date: z.string() }),
      verification: z.object({ reason: z.string() }),
    })
    .parse(parseGit(raw));
  if (
    !/^[0-9a-f]{40}$/.test(value.sha) ||
    value.tree.sha !== tree ||
    value.parents.length !== 1 ||
    value.parents[0]?.sha !== parent
  )
    throw new Error("gh commit malformed response");
  for (const received of [value.author, value.committer])
    if (
      received.name !== identity.name ||
      received.email !== identity.email ||
      !Number.isFinite(Date.parse(received.date)) ||
      !Number.isFinite(Date.parse(identity.date)) ||
      Date.parse(received.date) !== Date.parse(identity.date)
    )
      throw new Error("gh commit malformed response");
  if (value.verification.reason !== "unsigned" && value.verification.reason !== "valid")
    throw new Error("gh commit malformed response");
  return value.sha;
}
function parseRef(raw: string, ref: string): string {
  const value = z.object({ ref: z.string(), object: z.object({ sha: z.string() }) }).parse(parseGit(raw));
  if (value.ref !== ref || !/^[0-9a-f]{40}$/.test(value.object.sha))
    throw new Error("gh createRef malformed response");
  return value.object.sha;
}
function blobSha(text: string): string {
  const bytes = Buffer.from(text, "utf8");
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}
function isUtf8(text: string): boolean {
  return !text.includes("\0") && Buffer.from(text, "utf8").toString("utf8") === text;
}
function parseCompare(raw: string, parent: string, commit: string) {
  const value = z
    .object({
      ahead_by: z.number().int(),
      total_commits: z.number().int(),
      commits: z.array(z.object({ sha: z.string(), parents: z.array(z.object({ sha: z.string() })) })),
      files: z.array(
        z.object({ status: z.string(), filename: z.string(), previous_filename: z.string().optional() }),
      ),
    })
    .parse(parseGit(raw));
  if (value.ahead_by !== 1 || value.total_commits !== 1 || value.commits.length !== 1)
    throw new Error("gh compareCommits is not exactly one commit ahead");
  const child = value.commits[0];
  if (child?.sha !== commit || child.parents.length !== 1 || child.parents[0]?.sha !== parent)
    throw new Error("gh compareCommits malformed ancestry");
  if (value.files.length > 100) throw new Error("gh compareCommits files over limit");
  const paths = new Set<string>();
  return {
    ahead_by: 1 as const,
    total_commits: 1 as const,
    files: value.files.map((file) => {
      const status = file.status === "removed" ? "deleted" : file.status;
      if (!(["modified", "added", "deleted", "renamed", "copied"] as const).includes(status as never))
        throw new Error("gh compareCommits unknown file status");
      validPath(file.filename);
      if (paths.has(file.filename)) throw new Error("gh compareCommits duplicate file path");
      paths.add(file.filename);
      if (file.previous_filename !== undefined) validPath(file.previous_filename);
      return {
        status: status as "modified" | "added" | "deleted" | "renamed" | "copied",
        path: file.filename,
        ...(file.previous_filename ? { previous_path: file.previous_filename } : {}),
      };
    }),
  };
}
function normalizeRepo(repo: string): string {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error(`invalid repo: ${repo}`);
  return repo.toLowerCase();
}
function validateProviderId(value: string, name: string): void {
  if (!value || value.length > 255 || hasControl(value)) throw new Error(`invalid ${name}: ${value}`);
}
function hasControl(value: string): boolean {
  return [...value].some((char) => {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127;
  });
}
function validatePath(value: string): void {
  if (!value || value.startsWith("/") || value.split("/").includes("..") || hasControl(value))
    throw new Error(`invalid path: ${value}`);
}
function isValidInlineComment(comment: { path: string; line: number; end_line?: number }): boolean {
  try {
    validatePath(comment.path);
    return (
      Number.isSafeInteger(comment.line) &&
      comment.line > 0 &&
      (comment.end_line === undefined ||
        (isRepoRelativePath(comment.path) &&
          !comment.path.includes("\\") &&
          !comment.path.split("/").some((part) => !part || part === ".") &&
          Number.isSafeInteger(comment.end_line) &&
          comment.end_line > comment.line))
    );
  } catch {
    return false;
  }
}

function appendSkippedInlineComments(
  summary: string,
  comments: { path: string; line: number; body: string }[],
): string {
  if (comments.length === 0) return summary;
  const next = `${summary}\n\n### Skipped invalid inline comments\n\n${comments.length} invalid inline comment${comments.length === 1 ? " was" : "s were"} skipped. See run report for full details.`;
  return isValidBody(next) ? next : summary;
}

function validateSha(value: string): void {
  if (!/^[0-9a-f]{40}$/i.test(value)) throw new Error(`invalid sha: ${value}`);
}
function isSha(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{40}$/i.test(value);
}

type GqlThreadNode = {
  id?: unknown;
  viewerCanResolve?: unknown;
  comments?: { nodes?: unknown[]; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } };
};
type AllThreadsPullRequest = {
  headRefOid?: unknown;
  baseRefOid?: unknown;
  reviewThreads?: { nodes?: unknown[]; pageInfo?: { hasNextPage?: unknown; endCursor?: unknown } };
};
type AllThreadsNode = {
  id?: unknown;
  diffSide?: unknown;
  comments?: { nodes?: AllThreadsComment[] };
  path?: unknown;
  line?: unknown;
  // `diffSide` belongs to the thread; originalCommit belongs to its root comment.
  originalLine?: unknown;
  startLine?: unknown;
  originalStartLine?: unknown;
  isResolved?: unknown;
  isOutdated?: unknown;
};
type AllThreadsComment = {
  id?: unknown;
  body?: unknown;
  isMinimized?: unknown;
  author?: { login?: unknown; __typename?: unknown };
  originalCommit?: { oid?: unknown };
};

class Notes {
  readonly items: string[] = [];
  add(note: string): void {
    if (!this.items.includes(note) && this.items.length < 10) this.items.push(note);
  }
}
function splitRepo(repo: string): [string, string] {
  const [owner, name] = normalizeRepo(repo).split("/") as [string, string];
  return [owner, name];
}
function pushComments(
  out: ThreadComment[],
  seen: Set<string>,
  nodes: unknown[] | undefined,
  notes: Notes,
): void {
  for (const item of nodes ?? []) {
    const node = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const authorNode =
      node.author && typeof node.author === "object" ? (node.author as Record<string, unknown>) : {};
    const commit =
      node.originalCommit && typeof node.originalCommit === "object"
        ? (node.originalCommit as Record<string, unknown>)
        : {};
    const id = typeof node.id === "string" ? node.id : typeof node.id === "number" ? String(node.id) : "";
    const body = typeof node.body === "string" ? node.body.slice(0, BODY_LIMIT) : undefined;
    const path = typeof node.path === "string" ? node.path : undefined;
    const created_at = typeof node.createdAt === "string" ? node.createdAt : undefined;
    if (!id || body === undefined || !path || !created_at) {
      notes.add("malformed comment skipped");
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    const author = typeof authorNode.login === "string" ? authorNode.login : "";
    out.push({
      id,
      author,
      author_is_bot: authorNode.__typename === "Bot",
      body,
      created_at,
      path,
      original_line: typeof node.originalLine === "number" ? node.originalLine : null,
      ...(node.originalStartLine === undefined
        ? {}
        : { original_start_line: positiveLine(node.originalStartLine) }),
      original_commit_id: typeof commit.oid === "string" ? commit.oid.toLowerCase() : null,
    });
  }
}
function positiveLine(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}
function extractFingerprint(body: string): string | undefined {
  return body.match(/<!-- revu:([0-9a-f]{40}) -->/)?.[1];
}
const bodyEncoder = new TextEncoder();
function isValidBody(value: string): boolean {
  return (
    !!value.trim() &&
    bodyEncoder.encode(value).length <= BODY_LIMIT &&
    !hasControl(value.replace(/[\n\r\t]/g, ""))
  );
}
function validateBody(value: string): void {
  if (!isValidBody(value)) throw new Error("invalid body");
}
function validateLogin(value: string): void {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(value)) throw new Error("invalid login");
}
function isPermission(value: unknown): value is CollaboratorPermission {
  return (
    value === "none" ||
    value === "read" ||
    value === "triage" ||
    value === "write" ||
    value === "maintain" ||
    value === "admin"
  );
}
function mutationId(kind: string, threadId: string, body: string): string {
  return `revu-${kind}-${Bun.hash(`${threadId}:${body}`).toString(16)}`;
}
async function gitShow(repoPath: string, sha: string, path: string): Promise<string> {
  const proc = Bun.spawn(["git", "-C", repoPath, "show", `${sha}:${path}`], {
    stdout: "pipe",
    stderr: "pipe",
    env: cleanGitEnv(),
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(bounded(stderr || stdout));
  return stdout;
}
function excerpt(
  opts: { sha: string; path: string; original_line: number },
  raw: string,
  radius: number,
): OriginalRefExcerpt {
  const lines = raw.split(/\r?\n/);
  if (opts.original_line > lines.length) return emptyExcerpt(opts, "missing", "line missing");
  const start = Math.max(1, opts.original_line - radius);
  const end = Math.min(lines.length, opts.original_line + radius);
  const text = lines
    .slice(start - 1, end)
    .map((line, index) => `${start + index}: ${line}`)
    .join("\n");
  const truncated = text.length > EXCERPT_LIMIT;
  return {
    status: truncated ? "truncated" : "ok",
    path: opts.path,
    sha: opts.sha.toLowerCase(),
    original_line: opts.original_line,
    start_line: start,
    end_line: end,
    text: truncated ? text.slice(0, EXCERPT_LIMIT) : text,
    ...(truncated ? { note: "excerpt truncated" } : {}),
  };
}
function emptyExcerpt(
  opts: { sha: string; path: string; original_line: number },
  status: "missing" | "error",
  note: string,
): OriginalRefExcerpt {
  return {
    status,
    path: opts.path,
    sha: opts.sha.toLowerCase(),
    original_line: opts.original_line,
    start_line: opts.original_line,
    end_line: opts.original_line,
    text: "",
    note: bounded(note),
  };
}

function checkRuns(
  payload: unknown,
): { id: number | string; name: string; status: string; conclusion: string; annotations_count: number }[] {
  const record =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};
  return Array.isArray(record.check_runs)
    ? record.check_runs.map((run) => {
        const item =
          run && typeof run === "object" && !Array.isArray(run) ? (run as Record<string, unknown>) : {};
        return {
          id: typeof item.id === "number" || typeof item.id === "string" ? item.id : "",
          name: typeof item.name === "string" ? item.name : "",
          status: typeof item.status === "string" ? item.status : "",
          conclusion: typeof item.conclusion === "string" ? item.conclusion : "",
          annotations_count: typeof item.annotations_count === "number" ? item.annotations_count : 0,
        };
      })
    : [];
}

function workflowRuns(payload: unknown): { id: number | string; head_sha: string }[] {
  const record =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};
  return Array.isArray(record.workflow_runs)
    ? record.workflow_runs.map((run) => {
        const item =
          run && typeof run === "object" && !Array.isArray(run) ? (run as Record<string, unknown>) : {};
        return {
          id: typeof item.id === "number" || typeof item.id === "string" ? item.id : "",
          head_sha: typeof item.head_sha === "string" ? item.head_sha.toLowerCase() : "",
        };
      })
    : [];
}

function parseAnnotationSlurp(raw: string): CheckRunAnnotation[] {
  const value = JSON.parse(raw);
  const pages = Array.isArray(value) && Array.isArray(value[0]) ? value.flat() : value;
  return z
    .array(
      z.object({
        path: z.string(),
        start_line: z.number().optional(),
        end_line: z.number().optional(),
        annotation_level: z.string().optional(),
        message: z.string().optional(),
      }),
    )
    .parse(pages)
    .map((item) => ({
      path: item.path,
      start_line: item.start_line,
      end_line: item.end_line,
      annotation_level: item.annotation_level,
      message: item.message,
    }));
}
function cleanEnv(preserveGhRouting = false): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(sanitizedChildEnv())) {
    if (
      value !== undefined &&
      !key.startsWith("GIT_") &&
      (preserveGhRouting || (key !== "GH_HOST" && key !== "GH_CONFIG_DIR"))
    )
      env[key] = value;
  }
  return env;
}
function cleanGitEnv(): Record<string, string> {
  const { GH_TOKEN: _gh, GITHUB_TOKEN: _github, ...env } = cleanEnv();
  return env;
}
function redact(value: string, token?: string): string {
  const text = token ? value.split(token).join("[redacted]") : value;
  return bounded(text);
}
function unsupported(name: string): never {
  throw new Error(`gh ${name} is not implemented in this phase`);
}
function bounded(value: string): string {
  return value.length > LIMIT ? `${value.slice(0, LIMIT)}…` : value;
}
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
