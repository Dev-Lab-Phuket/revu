import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GhVcsProvider } from "../src/vcs/gh.ts";
import { isRefConflictError, isResolvePermissionError } from "../src/vcs/provider.ts";

type GhCall = { args: string[]; input: string };

const sha = "a".repeat(40);
const fp = "1".repeat(40);

describe("Phase 4C VCS feedback transport", () => {
  test("listThreads paginates, dedupes, filters markers, maps bot/original fields, caps", async () => {
    const { dir, bin, log } = await fakeGh([
      gqlThreads(true, "outer", [
        thread("t1", true, [comment("c1", fp, true), comment("c2", "tail", false)]),
        unmarkedThread("t2"),
      ]),
      gqlThreads(false, null, [thread("t3", false), thread("bad", false, [{ nope: true }] as unknown[])]),
    ]);
    try {
      const result = await new GhVcsProvider(bin).listThreads({ repo: "O/R", number: 9 });
      expect(result.status).toBe("partial");
      expect(result.notes).toEqual(["comment page cap reached", "malformed comment skipped"]);
      expect(result.threads.map((t) => t.id)).toEqual(["t1", "t3"]);
      expect(result.threads[0]?.comments.map((c) => c.id)).toEqual(["c1", "c2"]);
      expect(result.threads[0]?.comments[0]).toMatchObject({
        author_is_bot: true,
        path: "src/a.ts",
        original_line: 7,
        original_commit_id: sha,
      });
      expect(result.threads[0]?.comments[1]?.author_is_bot).toBe(false);
      const calls = await callsFrom(log);
      const [first, second] = calls as [GhCall, GhCall];
      expect(calls).toHaveLength(2);
      expect(JSON.parse(first.input).query).toContain("query RevuReviewThreads");
      expect(JSON.parse(first.input).query).toContain("reviewThreads(first: 100, after: $after)");
      expect(JSON.parse(first.input).query).toContain("viewerCanResolve");
      expect(JSON.parse(first.input).query).toMatch(/originalCommit\s*\{\s*oid\s*\}/);
      expect(JSON.parse(first.input).variables).toMatchObject({ owner: "o", name: "r", after: null });
      expect(JSON.parse(second.input).variables.after).toBe("outer");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("thread page cap stops further network work", async () => {
    const { dir, bin, log } = await fakeGh(
      Array.from({ length: 6 }, (_, i) => gqlThreads(true, String(i), [unmarkedThread(String(i))])),
    );
    try {
      const result = await new GhVcsProvider(bin).listThreads({ repo: "o/r", number: 1 });
      expect(result).toMatchObject({ status: "partial", notes: ["thread page cap reached"] });
      expect(await callsFrom(log)).toHaveLength(5);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reply/resolve variables validate input and use deterministic client ids", async () => {
    const { dir, bin, log } = await fakeGh([
      { data: {} },
      { data: { resolveReviewThread: { thread: { isResolved: true } } } },
    ]);
    try {
      const gh = new GhVcsProvider(bin);
      await gh.reply({ repo: "o/r", number: 1 }, "thread1", "body");
      await gh.resolveThread({ repo: "o/r", number: 1 }, "thread1");
      await expect(gh.reply({ repo: "o/r", number: 1 }, "bad\n", "body")).rejects.toThrow(
        /invalid thread_id/,
      );
      await expect(gh.reply({ repo: "o/r", number: 1 }, "thread1", "bad\u0001")).rejects.toThrow(
        /invalid body/,
      );
      const calls = await callsFrom(log);
      const [replyCall, resolveCall] = calls as [GhCall, GhCall];
      const reply = JSON.parse(replyCall.input);
      const resolve = JSON.parse(resolveCall.input);
      expect(reply.query).toContain("addPullRequestReviewThreadReply");
      expect(resolve.query).toContain("resolveReviewThread");
      expect(reply.variables).toMatchObject({ threadId: "thread1", body: "body" });
      expect(resolve.variables.threadId).toBe("thread1");
      expect(reply.variables.clientMutationId).toBeTruthy();
      expect(reply.variables.clientMutationId).not.toBe(resolve.variables.clientMutationId);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("resolve authorization classifier excludes transient and malformed responses", async () => {
    for (const [message, expected] of [
      ["HTTP 401", true],
      ["HTTP 403", true],
      ["HTTP 403 secondary rate limit", false],
      ["GraphQL FORBIDDEN", true],
      ["GraphQL UNAUTHORIZED", true],
      ["HTTP 429", false],
      ["HTTP 503", false],
      ["network reset", false],
      ["gh resolveThread response did not confirm resolution", false],
    ] as const)
      expect(isResolvePermissionError(new Error(message))).toBe(expected);
    const { dir, bin } = await fakeGh([{ data: { resolveReviewThread: { thread: { isResolved: false } } } }]);
    try {
      await expect(
        new GhVcsProvider(bin).resolveThread({ repo: "o/r", number: 1 }, "thread1"),
      ).rejects.toThrow(/did not confirm resolution/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("ref conflict classifier accepts only exact branch conflict errors", () => {
    for (const [message, expected] of [
      ["branch ref conflict: revu/fix/pr-409", true],
      ["gh: HTTP 502 for revu/fix/pr-409", false],
      ["HTTP 409", false],
      ["422 reference already exists", false],
      ["timeout", false],
      ["network reset", false],
    ] as const)
      expect(isRefConflictError(new Error(message))).toBe(expected);
  });

  test("permissions accept exact values and malformed/errors fail closed", async () => {
    const { dir, bin } = await fakeGh([
      { permission: "read" },
      { permission: "triage" },
      { permission: "write" },
      { permission: "maintain" },
      { permission: "admin" },
      { permission: "none" },
      { permission: "owner" },
    ]);
    try {
      const gh = new GhVcsProvider(bin);
      for (const permission of ["read", "triage", "write", "maintain", "admin", "none"] as const)
        await expect(gh.collaboratorPermission({ repo: "o/r", number: 1 }, "octo")).resolves.toBe(permission);
      await expect(gh.collaboratorPermission({ repo: "o/r", number: 1 }, "octo")).rejects.toThrow(
        /malformed/,
      );
      await expect(gh.collaboratorPermission({ repo: "o/r", number: 1 }, "-bad")).rejects.toThrow(
        /invalid login/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("originalRefExcerpt local sha, exact GET raw fallback, and unsafe refs", async () => {
    const repo = await mkdtemp(join(tmpdir(), "revu-vcs-repo-"));
    const ghDir = await mkdtemp(join(tmpdir(), "revu-vcs-gh-"));
    try {
      await mkdir(join(repo, "src"));
      await Bun.write(join(repo, "src/a.ts"), "one\ntwo\nthree\n");
      await run(["git", "-C", repo, "init"]);
      await run(["git", "-C", repo, "add", "."]);
      await run(["git", "-C", repo, "commit", "-m", "init"]);
      const commit = (await run(["git", "-C", repo, "rev-parse", "HEAD"])).trim();
      const local = await new GhVcsProvider("gh").originalRefExcerpt(
        { repo: "o/r", number: 1 },
        { sha: commit, path: "src/a.ts", original_line: 2, repoPath: repo, radius: 1 },
      );
      expect(local.text).toContain("2: two");
      const { bin, log } = await fakeGh(["uno\ndos\ntres\n"], ghDir);
      const remote = await new GhVcsProvider(bin).originalRefExcerpt(
        { repo: "o/r", number: 1 },
        { sha, path: "src/a.ts", original_line: 2, radius: 0 },
      );
      expect(remote.text).toBe("2: dos");
      const [rawCall] = (await callsFrom(log)) as [GhCall];
      expect(rawCall.args).toEqual([
        "api",
        "repos/o/r/contents/src/a.ts",
        "-H",
        "Accept: application/vnd.github.raw",
        "--method",
        "GET",
        "-f",
        `ref=${sha}`,
      ]);
      await expect(
        new GhVcsProvider(bin).originalRefExcerpt(
          { repo: "o/r", number: 1 },
          { sha: "x", path: "src/a.ts", original_line: 1 },
        ),
      ).rejects.toThrow(/invalid sha/);
      await expect(
        new GhVcsProvider(bin).originalRefExcerpt(
          { repo: "o/r", number: 1 },
          { sha, path: "../x", original_line: 1 },
        ),
      ).rejects.toThrow(/invalid path/);
    } finally {
      await rm(repo, { recursive: true, force: true });
      await rm(ghDir, { recursive: true, force: true });
    }
  });
});

test("issue comments validate paginated command metadata and mutations", async () => {
  const comment = {
    id: 42,
    body: "@revu review",
    user: { login: "octo", type: "User" },
    author_association: "MEMBER",
    performed_via_github_app: { id: 9 },
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
  };
  const { dir, bin, log } = await fakeGh([[comment], [comment], comment, {}, {}, {}]);
  try {
    const gh = new GhVcsProvider(bin);
    await expect(gh.listIssueComments({ repo: "O/R", number: 7 })).resolves.toEqual([
      expect.objectContaining({ id: "42" }),
    ]);
    await expect(
      gh.listIssueComments({ repo: "O/R", number: 7 }, { since: "2026-01-01T00:00:00Z" }),
    ).resolves.toEqual([
      expect.objectContaining({
        id: "42",
        author: { login: "octo", type: "User" },
        author_association: "MEMBER",
        performed_via_github_app: { id: 9 },
      }),
    ]);
    await expect(gh.postIssueComment({ repo: "o/r", number: 7 }, "reply")).resolves.toMatchObject({
      id: "42",
      body: "@revu review",
    });
    for (const reaction of ["eyes", "+1", "confused"] as const)
      await gh.addIssueCommentReaction({ repo: "o/r", number: 7 }, "42", reaction);
    const calls = await callsFrom(log);
    expect(calls[0]?.args).toEqual([
      "api",
      "--method",
      "GET",
      "repos/o/r/issues/7/comments",
      "--paginate",
      "--slurp",
      "-f",
      "per_page=100",
    ]);
    expect(calls[1]?.args).toEqual([
      "api",
      "--method",
      "GET",
      "repos/o/r/issues/7/comments",
      "--paginate",
      "--slurp",
      "-f",
      "per_page=100",
      "-f",
      "since=2026-01-01T00:00:00Z",
    ]);
    expect(JSON.parse(calls[2]?.input ?? "")).toEqual({ body: "reply" });
    expect(calls.slice(3).map((call) => JSON.parse(call.input).content)).toEqual(["eyes", "+1", "confused"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("issue comments flatten complete pagination without local caps", async () => {
  const comment = {
    body: "@revu review",
    user: { login: "octo", type: "User" },
    author_association: "MEMBER",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  };
  const pages = Array.from({ length: 11 }, (_, page) =>
    Array.from({ length: 100 }, (_, index) => ({ ...comment, id: page * 100 + index + 1 })),
  );
  const { dir, bin } = await fakeGh([pages, [[], {}]]);
  try {
    const gh = new GhVcsProvider(bin);
    const comments = await gh.listIssueComments({ repo: "o/r", number: 1 });
    expect(comments).toHaveLength(1_100);
    expect(comments[0]?.id).toBe("1");
    expect(comments.at(-1)?.id).toBe("1100");
    await expect(gh.listIssueComments({ repo: "o/r", number: 1 })).rejects.toMatchObject({
      name: "ZodError",
      issues: expect.any(Array),
    });
    await expect(gh.listIssueComments({ repo: "o/r", number: 1 }, { since: "bad" })).rejects.toThrow(
      /invalid since/,
    );
    await expect(gh.postIssueComment({ repo: "o/r", number: 1 }, "bad\u0001")).rejects.toThrow(
      /invalid body/,
    );
    await expect(gh.addIssueCommentReaction({ repo: "o/r", number: 1 }, "bad\n", "eyes")).rejects.toThrow(
      /invalid comment_id/,
    );
    await expect(
      gh.addIssueCommentReaction({ repo: "o/r", number: 1 }, "42", "heart" as never),
    ).rejects.toThrow(/invalid reaction/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("issue comments preserve large inbound bodies while outbound bodies remain bounded", async () => {
  const ascii = "a".repeat(65_536);
  const multibyte = "€".repeat(20_001);
  const comment = {
    user: { login: "octo", type: "User" },
    author_association: "MEMBER",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  };
  const { dir, bin } = await fakeGh([
    [
      { ...comment, id: 1, body: ascii },
      { ...comment, id: 2, body: multibyte },
    ],
  ]);
  try {
    const gh = new GhVcsProvider(bin);
    await expect(gh.listIssueComments({ repo: "o/r", number: 1 })).resolves.toEqual([
      expect.objectContaining({ id: "1", body: ascii }),
      expect.objectContaining({ id: "2", body: multibyte }),
    ]);
    await expect(gh.postIssueComment({ repo: "o/r", number: 1 }, "a".repeat(60_001))).rejects.toThrow(
      /invalid body/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("issue comment schema rejects malformed actor, app, and dates", async () => {
  const base = {
    id: 42,
    body: "@revu review",
    user: { login: "octo", type: "User" },
    author_association: "MEMBER",
    performed_via_github_app: { id: 9 },
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
  };
  const responses = [
    { ...base, user: { login: "octo", type: "" } },
    { ...base, author_association: 1 },
    { ...base, performed_via_github_app: { id: 0 } },
    { ...base, created_at: "not-a-date" },
  ].map((comment) => [comment]);
  const { dir, bin } = await fakeGh(responses);
  try {
    const gh = new GhVcsProvider(bin);
    for (const path of [
      [0, "user", "type"],
      [0, "author_association"],
      [0, "performed_via_github_app", "id"],
      [0, "created_at"],
    ])
      await expect(gh.listIssueComments({ repo: "o/r", number: 1 })).rejects.toMatchObject({
        name: "ZodError",
        issues: [expect.objectContaining({ path })],
      });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("issues fetch explicit pages, stop on a short page, and preserve validated bodies", async () => {
  const fullPage = Array.from({ length: 100 }, (_, index) => issue(index + 1, "body"));
  fullPage[0] = issue(1, "first\nsecond\tline\rthird");
  fullPage[1] = { ...issue(2, "pull request"), pull_request: {} } as never;
  fullPage[2] = issue(3, null);
  fullPage[3] = issue(4, "");
  const { dir, bin, log } = await fakeGh([fullPage, [issue(1, "duplicate"), issue(101, "last")]]);
  try {
    await expect(new GhVcsProvider(bin).listIssues("O/R")).resolves.toMatchObject({
      complete: true,
      issues: expect.arrayContaining([
        expect.objectContaining({ number: 1, body: "first\nsecond\tline\rthird" }),
        expect.objectContaining({ number: 3, body: "" }),
        expect.objectContaining({ number: 4, body: "" }),
        expect.objectContaining({ number: 101, body: "last" }),
      ]),
    });
    const calls = await callsFrom(log);
    expect(calls).toHaveLength(2);
    expect(calls.map((call) => call.args)).toEqual([
      ["api", "--method", "GET", "repos/o/r/issues?state=all&per_page=100&page=1"],
      ["api", "--method", "GET", "repos/o/r/issues?state=all&per_page=100&page=2"],
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("issues reject NUL and ESC bodies", async () => {
  const { dir, bin, log } = await fakeGh([[issue(1, "bad\u0000")], [issue(1, "bad\u001b")]]);
  try {
    const gh = new GhVcsProvider(bin);
    await expect(gh.listIssues("o/r")).rejects.toThrow(/invalid issue body/);
    await expect(gh.listIssues("o/r")).rejects.toThrow(/invalid issue body/);
    await expect(gh.createIssue("o/r", { title: "title", body: "bad\u0000" })).rejects.toThrow(
      /invalid issue body/,
    );
    await expect(gh.createIssue("o/r", { title: "title", body: "bad\u001b" })).rejects.toThrow(
      /invalid issue body/,
    );
    expect(await callsFrom(log)).toHaveLength(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("issues accept multiline Markdown bodies", async () => {
  const body = "description\nwith\ttab\rand more";
  const changed = "changed\nwith\ttab\rand more";
  const { dir, bin, log } = await fakeGh([issue(1, body), issue(1, "created"), issue(1, changed)]);
  try {
    const gh = new GhVcsProvider(bin);
    await gh.createIssue("O/R", { title: "Created", body });
    await gh.updateIssue("O/R", 1, { state: "closed", state_reason: "completed" });
    await gh.updateIssue("O/R", 1, { body: changed });
    const calls = await callsFrom(log);
    expect(calls[0]?.args).toEqual([
      "api",
      "repos/o/r/issues",
      "--method",
      "POST",
      "-f",
      "title=Created",
      "-f",
      `body=${body}`,
    ]);
    expect(calls[1]?.args).toEqual([
      "api",
      "repos/o/r/issues/1",
      "--method",
      "PATCH",
      "-f",
      "state=closed",
      "-f",
      "state_reason=completed",
    ]);
    expect(calls[2]?.args).toEqual([
      "api",
      "repos/o/r/issues/1",
      "--method",
      "PATCH",
      "-f",
      `body=${changed}`,
    ]);
    expect(calls.every((call) => call.input === "")).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// These pagination integrations launch 12–21 real subprocesses; allow startup headroom on busy hosts.
// Keep the page counts and completeness assertions strict rather than reducing the fixture coverage.
test("issues probe once after the raw boundary and retain managed entries before it", async () => {
  const pages = fullIssuePages();
  const lastPage = pages[19];
  if (!lastPage) throw new Error("missing final issue page");
  lastPage[98] = issue(1_999, "<!-- revu:managed:start -->managed<!-- revu:managed:end -->");
  lastPage[99] = issue(2_000, `<!-- revu:scan:o/r:${fp} -->`);
  const { dir, bin, log } = await fakeGh([...pages, [issue(2_001, "beyond boundary")]]);
  try {
    const listed = await new GhVcsProvider(bin).listIssues("o/r");
    expect(listed.complete).toBe(false);
    expect(listed.issues).toHaveLength(1_002);
    expect(listed.issues).toContainEqual(expect.objectContaining({ number: 1_999 }));
    expect(listed.issues).toContainEqual(expect.objectContaining({ number: 2_000 }));
    const calls = await callsFrom(log);
    expect(calls).toHaveLength(21);
    expect(calls[20]?.args).toEqual([
      "api",
      "--method",
      "GET",
      "repos/o/r/issues?state=all&per_page=100&page=21",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);

test("issues mark exact raw-boundary listings complete after an empty probe", async () => {
  const { dir, bin, log } = await fakeGh([...fullIssuePages(), []]);
  try {
    const listed = await new GhVcsProvider(bin).listIssues("o/r");
    expect(listed.complete).toBe(true);
    expect(listed.issues).toHaveLength(1_000);
    expect(await callsFrom(log)).toHaveLength(21);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);

test("issues exhaust pages beyond the ordinary retention cap", async () => {
  const pages = fullIssuePages().slice(0, 11);
  const { dir, bin, log } = await fakeGh([...pages, []]);
  try {
    const listed = await new GhVcsProvider(bin).listIssues("o/r");
    expect(listed.complete).toBe(true);
    expect(listed.issues).toHaveLength(1_000);
    expect(await callsFrom(log)).toHaveLength(12);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);

test("issues reject malformed pages and return incomplete on oversized raw responses", async () => {
  const { dir, bin } = await fakeGh([{ items: [] }, "x".repeat(1_000_001)]);
  try {
    const gh = new GhVcsProvider(bin);
    await expect(gh.listIssues("o/r")).rejects.toMatchObject({
      name: "ZodError",
      issues: [expect.objectContaining({ code: "invalid_type", expected: "array", path: [] })],
    });
    await expect(gh.listIssues("o/r")).resolves.toEqual({ complete: false, issues: [] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("issues validate UTF-8 bounds and preserve sparse mutation argv", async () => {
  const { dir, bin, log } = await fakeGh([{ ...issue(1, "body"), state_reason: null }, issue(1, "body")]);
  try {
    const gh = new GhVcsProvider(bin);
    const created = await gh.createIssue("O/R", { title: "Created" });
    expect(created).not.toHaveProperty("state_reason");
    await expect(gh.createIssue("o/r", { title: "bad\u0001" })).rejects.toThrow(/invalid issue title/);
    await expect(gh.createIssue("o/r", { title: "€".repeat(86) })).rejects.toThrow(/invalid issue title/);
    await expect(gh.createIssue("o/r", { title: "title", body: "bad\u0001" })).rejects.toThrow(
      /invalid issue body/,
    );
    await expect(gh.createIssue("o/r", { title: "title", body: "€".repeat(20_001) })).rejects.toThrow(
      /invalid issue body/,
    );
    await gh.updateIssue("O/R", 1, { state: "closed", state_reason: "completed" });
    const calls = await callsFrom(log);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.args).toEqual(["api", "repos/o/r/issues", "--method", "POST", "-f", "title=Created"]);
    expect(calls[1]?.args).toEqual([
      "api",
      "repos/o/r/issues/1",
      "--method",
      "PATCH",
      "-f",
      "state=closed",
      "-f",
      "state_reason=completed",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("issues accept reopened responses without permitting reopen mutations", async () => {
  const { dir, bin, log } = await fakeGh([{ ...issue(1, "body"), state_reason: "reopened" }]);
  try {
    const gh = new GhVcsProvider(bin);
    await expect(gh.createIssue("o/r", { title: "title" })).resolves.toMatchObject({
      state_reason: "reopened",
    });
    const calls = await callsFrom(log);
    await expect(
      gh.updateIssue("o/r", 1, { state: "open", state_reason: "reopened" } as never),
    ).rejects.toThrow(/invalid issue state transition/);
    expect(await callsFrom(log)).toEqual(calls);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function issue(number: number, body: string | null) {
  return {
    number,
    title: `Issue ${number}`,
    body,
    state: "open",
    html_url: `https://github.com/o/r/issues/${number}`,
    updated_at: "2026-01-01T00:00:00Z",
  };
}
function fullIssuePages() {
  return Array.from({ length: 20 }, (_, page) =>
    Array.from({ length: 100 }, (_, index) => issue(page * 100 + index + 1, "body")),
  );
}

const parent = "b".repeat(40);
const commit = "c".repeat(40);
function prMetadata(head = "Owner/Repo", cross = false) {
  const [owner, name] = head.split("/");
  return {
    number: 1,
    baseRefName: "main",
    baseRefOid: parent,
    headRefName: "fix",
    headRefOid: commit,
    author: { login: "octo" },
    headRepository: { name, owner: { login: owner } },
    headRepositoryOwner: { login: owner },
    isCrossRepository: cross,
  };
}
function comparison(files: unknown[] = []) {
  return { ahead_by: 1, total_commits: 1, commits: [{ sha: commit, parents: [{ sha: parent }] }], files };
}
test("PR head evidence and compare commits fail closed", async () => {
  const { dir, bin } = await fakeGh([
    prMetadata(),
    {
      ...prMetadata("example-owner/revu"),
      headRepository: { name: "revu", nameWithOwner: "example-owner/revu", owner: null },
      headRepositoryOwner: { login: "example-owner" },
    },
    {
      ...prMetadata("example-owner/revu"),
      headRepository: { name: "revu", nameWithOwner: "other/revu", owner: null },
      headRepositoryOwner: { login: "example-owner" },
    },
    prMetadata("Fork/Repo", true),
    { ...prMetadata(), headRepository: null },
    { ...prMetadata(), headRepositoryOwner: null },
    { ...prMetadata(), isCrossRepository: undefined },
    { ...prMetadata(), headRepositoryOwner: { login: "Other" } },
    prMetadata("Fork/Repo", false),
    comparison([
      { status: "removed", filename: "old.ts" },
      { status: "renamed", filename: "new.ts", previous_filename: "old.ts" },
    ]),
    comparison([{ status: "unknown", filename: "a" }]),
    comparison([
      { status: "added", filename: "a" },
      { status: "deleted", filename: "a" },
    ]),
    { ...comparison(), ahead_by: 2, total_commits: 2 },
    { ...comparison(), files: undefined },
  ]);
  try {
    const gh = new GhVcsProvider(bin);
    const short = {
      repo: "owner/repo",
      number: 1,
      base_sha: parent,
      head_sha: commit,
      base_ref: "main",
      head_ref: "fix",
      author: "octo",
    };
    await expect(gh.prInfo({ repo: "owner/repo", number: 1 })).resolves.toMatchObject({
      head_repo: "owner/repo",
      is_cross_repository: false,
    });
    await expect(gh.prInfo({ repo: "example-owner/revu", number: 1 })).resolves.toEqual({
      ...short,
      repo: "example-owner/revu",
      head_repo: "example-owner/revu",
      is_cross_repository: false,
    });
    await expect(gh.prInfo({ repo: "example-owner/revu", number: 1 })).rejects.toThrow(
      /head repository evidence is inconsistent/,
    );
    await expect(gh.prInfo({ repo: "owner/repo", number: 1 })).resolves.toMatchObject({
      head_repo: "fork/repo",
      is_cross_repository: true,
    });
    await expect(gh.prInfo({ repo: "owner/repo", number: 1 })).resolves.toEqual(short);
    await expect(gh.prInfo({ repo: "owner/repo", number: 1 })).resolves.toEqual(short);
    await expect(gh.prInfo({ repo: "owner/repo", number: 1 })).resolves.toEqual(short);
    await expect(gh.prInfo({ repo: "owner/repo", number: 1 })).rejects.toThrow(
      /head repository owner evidence is inconsistent/,
    );
    await expect(gh.prInfo({ repo: "owner/repo", number: 1 })).rejects.toThrow(
      /head repository evidence is inconsistent/,
    );
    await expect(gh.compareCommits("owner/repo", parent, commit)).resolves.toEqual({
      ahead_by: 1,
      total_commits: 1,
      files: [
        { status: "deleted", path: "old.ts" },
        { status: "renamed", path: "new.ts", previous_path: "old.ts" },
      ],
    });
    for (const reason of [
      "gh compareCommits unknown file status",
      "gh compareCommits duplicate file path",
      "gh compareCommits is not exactly one commit ahead",
    ])
      await expect(gh.compareCommits("owner/repo", parent, commit)).rejects.toThrow(reason);
    await expect(gh.compareCommits("owner/repo", parent, commit)).rejects.toMatchObject({
      name: "ZodError",
      issues: [expect.objectContaining({ code: "invalid_type", path: ["files"] })],
    });
    await expect(gh.compareCommits("owner/repo", parent.toUpperCase(), commit)).rejects.toThrow(
      /invalid sha/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("compare accepts projected responses above ordinary limits and rejects Git Data cap overflow", async () => {
  const files = Array.from({ length: 100 }, (_, index) => ({ status: "modified", filename: `${index}.ts` }));
  const { dir, bin } = await fakeGh([
    comparison([{ status: "modified", filename: "a.ts", patch: "x".repeat(8_001) }]),
    comparison([{ status: "modified", filename: "a.ts", patch: "x".repeat(1_048_576) }]),
    comparison(files),
    comparison([...files, { status: "modified", filename: "overflow.ts" }]),
  ]);
  try {
    const gh = new GhVcsProvider(bin);
    await expect(gh.compareCommits("owner/repo", parent, commit)).resolves.toMatchObject({
      files: [{ status: "modified", path: "a.ts" }],
    });
    await expect(gh.compareCommits("owner/repo", parent, commit)).rejects.toThrow(/response too large/);
    await expect(gh.compareCommits("owner/repo", parent, commit)).resolves.toMatchObject({
      files: Array.from({ length: 100 }, (_, index) => ({ status: "modified", path: `${index}.ts` })),
    });
    await expect(gh.compareCommits("owner/repo", parent, commit)).rejects.toThrow(/files over limit/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
const author = { name: "Revu", email: "revu[bot]@users.noreply.github.com", date: "2026-09-22T00:00:00Z" };
const blob = "ce013625030ba8dba906f756967f9e9ca394464a";
function commitResponse(tree: string, overrides: Record<string, unknown> = {}) {
  return {
    sha: commit,
    tree: { sha: tree },
    parents: [{ sha: parent }],
    author,
    committer: author,
    verification: { reason: "unsigned" },
    ...overrides,
  };
}
async function commitWith(responses: unknown[], text = "hello\n") {
  const { dir, bin } = await fakeGh(responses);
  try {
    return await new GhVcsProvider(bin).createCommitFromFiles({
      repo: "o/r",
      parent_sha: parent,
      files: [{ path: "a.txt", text, mode: "100644" }],
      message: "fix",
      author,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
describe("Git Data commit validates remote objects", () => {
  const tree = "d".repeat(40);
  test("accepts large but valid parent, tree and commit responses", async () => {
    await expect(
      commitWith([
        { sha: parent, tree: { sha: tree }, message: "x".repeat(8_001) },
        { sha: blob },
        { sha: "e".repeat(40), entries: "x".repeat(8_001) },
        commitResponse("e".repeat(40)),
      ]),
    ).resolves.toMatchObject({ blob_count: 1 });
  }, 10_000);
  test("rejects blob SHA mismatch", async () => {
    await expect(commitWith([{ sha: parent, tree: { sha: tree } }, { sha: "a".repeat(40) }])).rejects.toThrow(
      /blob SHA mismatch/,
    );
  }, 10_000);
  test.each([
    ["tree mismatch", commitResponse("f".repeat(40))],
    ["wrong parent", commitResponse("e".repeat(40), { parents: [{ sha: commit }] })],
    ["author name", commitResponse("e".repeat(40), { author: { ...author, name: "Other" } })],
    ["committer name", commitResponse("e".repeat(40), { committer: { ...author, name: "Other" } })],
    ["author date", commitResponse("e".repeat(40), { author: { ...author, date: "2026-09-23T00:00:00Z" } })],
  ])(
    "rejects %s",
    async (_name, response) => {
      await expect(
        commitWith([{ sha: parent, tree: { sha: tree } }, { sha: blob }, { sha: "e".repeat(40) }, response]),
      ).rejects.toThrow(/commit malformed/);
    },
    10_000,
  );
  test("accepts millisecond-normalized dates", async () => {
    await expect(
      commitWith([
        { sha: parent, tree: { sha: tree } },
        { sha: blob },
        { sha: "e".repeat(40) },
        commitResponse("e".repeat(40), {
          author: { ...author, date: "2026-09-22T00:00:00.000Z" },
          committer: { ...author, date: "2026-09-22T00:00:00.000Z" },
        }),
      ]),
    ).resolves.toMatchObject({ blob_count: 1 });
  }, 10_000);
  test("rejects NUL file content", async () => {
    await expect(commitWith([{ sha: parent, tree: { sha: tree } }], "hello\0")).rejects.toThrow(
      /invalid commit file/,
    );
  }, 10_000);
});
test("createRef treats existing matching refs as idempotent", async () => {
  for (const [status, actual, expected] of [
    [409, parent, "exists"],
    [422, parent, "exists"],
    [409, commit, "conflict"],
    [422, commit, "conflict"],
  ] as const) {
    const { dir, bin } = await fakeGh([
      { error: `HTTP ${status} already exists` },
      { ref: "refs/heads/fix", object: { sha: actual } },
    ]);
    try {
      const result = new GhVcsProvider(bin).createRef("o/r", "fix", parent);
      if (expected === "exists") await expect(result).resolves.toEqual({ status: "exists", sha: parent });
      else await expect(result).rejects.toThrow(/branch ref conflict/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function thread(id: string, hasMore: boolean, nodes: unknown[] = [comment("c1", fp, true)]) {
  return {
    id,
    isResolved: false,
    path: "src/a.ts",
    line: 7,
    comments: { pageInfo: { hasNextPage: hasMore, endCursor: hasMore ? "nested" : null }, nodes },
  };
}
function unmarkedThread(id: string) {
  return thread(id, false, [comment("u", "no marker", false)]);
}
function comment(id: string, body: string, bot: boolean) {
  return {
    id,
    body: body === fp ? `body\n<!-- revu:${body} -->` : body,
    createdAt: "2026-01-01T00:00:00Z",
    path: "src/a.ts",
    originalLine: 7,
    originalCommit: { oid: sha },
    author: { __typename: bot ? "Bot" : "User", login: bot ? "revu" : "octo" },
  };
}
function gqlThreads(hasNextPage: boolean, endCursor: string | null, nodes: unknown[]) {
  return {
    data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage, endCursor }, nodes } } } },
  };
}
function gqlComments(hasNextPage: boolean, endCursor: string | null, nodes: unknown[]) {
  return { data: { node: { comments: { pageInfo: { hasNextPage, endCursor }, nodes } } } };
}
async function fakeGh(responses: unknown[], dir = "") {
  const root = dir || (await mkdtemp(join(tmpdir(), "revu-vcs-gh-")));
  const responseFile = join(root, "responses.json");
  const log = join(root, "calls.jsonl");
  const bin = join(root, "fake-gh");
  const scriptFile = join(root, "fake-gh.js");
  await Bun.write(responseFile, JSON.stringify(responses));
  const script = [
    "const args=Bun.argv.slice(2);",
    "const input=await Bun.stdin.text();",
    `const log=${JSON.stringify(log)};`,
    `const responseFile=${JSON.stringify(responseFile)};`,
    'const old=await Bun.file(log).exists()?await Bun.file(log).text():"";',
    'const i=old.trim()?old.trim().split("\\n").length:0;',
    'await Bun.write(log,old+JSON.stringify({args,input})+"\\n");',
    "const r=JSON.parse(await Bun.file(responseFile).text())[i];",
    'process.stdout.write(typeof r==="string"?r:JSON.stringify(r));',
    'if(r&&typeof r==="object"&&"error" in r){process.stderr.write(String(r.error));process.exit(1)}',
  ].join("\n");
  await Bun.write(scriptFile, script);
  // Avoid PATH shims and their per-page startup cost; quote paths with spaces or apostrophes.
  const command = [process.execPath, scriptFile].map((path) => `'${path.replace(/'/g, "'\\''")}'`).join(" ");
  await Bun.write(bin, `#!/bin/sh\nexec ${command} "$@"\n`);
  await chmod(bin, 0o755);
  return { dir: root, bin, log };
}
test("fake gh transport runs without a PATH-provided Bun", async () => {
  const response = { permission: "read" };
  const { dir, bin } = await fakeGh([response]);
  try {
    const proc = Bun.spawn([bin, "api"], {
      env: { ...process.env, PATH: dir },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual(response);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
async function callsFrom(path: string): Promise<{ args: string[]; input: string }[]> {
  return (await Bun.file(path).text())
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}
async function run(cmd: string[]): Promise<string> {
  const proc = Bun.spawn(cmd, {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...Bun.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(stderr || stdout);
  return stdout;
}
