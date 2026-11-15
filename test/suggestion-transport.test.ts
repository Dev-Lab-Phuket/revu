import { expect, test } from "bun:test";
import { goldenFromThreads } from "../src/bench/record.ts";
import { buildGithubReviewPlan } from "../src/output/github.ts";
import { renderReviewBody } from "../src/output/review-body.ts";
import { validateSuggestion } from "../src/output/suggestion.ts";
import type { Finding } from "../src/types.ts";
import { GhVcsProvider } from "../src/vcs/gh.ts";
import type { AllReviewThread, InlineReviewComment } from "../src/vcs/provider.ts";

const sha = "a".repeat(40);
const fp = "b".repeat(40);
const marker = `<!-- revu:${fp} -->`;
const finding: Finding & { fingerprint: string } = {
  id: "edit",
  fingerprint: fp,
  source: "correctness",
  kind: "bug",
  severity: "high",
  file: "src/a.ts",
  line: 2,
  end_line: 3,
  title: "Bug",
  body: "Authored rationale",
  confidence: 1,
  verdict: "real",
  suggestion_base: "old\nvalue",
  suggestion: "new\nvalue",
};
function plan(f = finding, native = true) {
  const checked = validateSuggestion({
    finding: f,
    source: "first\nold\nvalue\n",
    headSha: sha,
    fullHunks: native ? [{ start: 1, end: 3 }] : [],
    addedLines: new Set([2]),
  });
  if (!checked.ok) throw new Error(checked.reason);
  return buildGithubReviewPlan({
    findings: [f],
    inline: [f],
    overflow: [],
    suggestions: new Map([[fp, checked.value]]),
  });
}
function mockGh(handler: (args: string[], input?: string) => unknown) {
  const gh = new GhVcsProvider();
  (gh as unknown as { gh: (...args: unknown[]) => Promise<string> }).gh = async (...args) =>
    JSON.stringify(handler(args[0] as string[], args[3] as string | undefined));
  return gh;
}
test("native range requires surviving host presentation and retains finding start", () => {
  const comment = plan().comments[0] ?? missing();
  expect(comment.line).toBe(2);
  expect(comment.end_line).toBe(3);
  expect(comment.body).toContain("Committable suggestion");
  expect(plan(finding, false).comments[0]).not.toHaveProperty("end_line");
  const huge = { ...finding, body: "x".repeat(65_000) };
  expect(plan(huge).comments[0]).not.toHaveProperty("end_line");
  expect(required(plan(huge).comments[0]).body).not.toContain("Committable suggestion");
  expect(finding.line).toBe(2);
});
test("review body checks native end pairing without moving identity", () => {
  const comment = plan().comments[0] ?? missing();
  const render = (comments: InlineReviewComment[]) =>
    renderReviewBody({ ref: { repo: "o/r", number: 1 }, commitId: sha, comments, findings: [finding] });
  expect(render([comment])).toContain("included 1 / omitted 0");
  expect(render([{ ...comment, end_line: 4 }])).toContain("included 0 / omitted 1");
});
test("GitHub translates multiline coordinates and skips invalid ranges without retry", async () => {
  const calls: { args: string[]; input: string | undefined }[] = [];
  const gh = mockGh((args, input) => {
    calls.push({ args, input });
    if (args[1]?.endsWith("/reviews")) return { id: 7 };
    if (args[1]?.includes("/reviews/7/comments")) return [[{ id: 8, body: marker }]];
    if (!args.includes("--method")) return [];
    return { id: 9 };
  });
  const comment = plan().comments[0] ?? missing();
  const { end_line: _endLine, ...single } = comment;
  const result = await gh.postReview(
    { repo: "o/r", number: 1 },
    {
      commitId: sha,
      event: "COMMENT",
      summaryMarkdown: "summary",
      comments: [
        comment,
        single,
        ...[0, 2, 1, 3.5, Number.MAX_SAFE_INTEGER + 1].map((end_line) => ({ ...comment, end_line })),
        { ...comment, path: "C:/unsafe" },
      ],
    },
  );
  const posts = calls.filter((c) => c.args[1]?.endsWith("/reviews"));
  expect(posts).toHaveLength(1);
  const payload = JSON.parse(required(required(posts[0]).input));
  expect(payload.comments).toHaveLength(2);
  expect(payload.comments[0]).toMatchObject({ start_line: 2, start_side: "RIGHT", line: 3, side: "RIGHT" });
  expect(payload.comments[1]).toMatchObject({ line: 2, side: "RIGHT" });
  expect(payload.comments[1]).not.toHaveProperty("start_line");
  expect(result.commentIds[fp]).toBe("8");
});
test("threads use start metadata and preserve legacy missing/null fields", async () => {
  for (const start of [2, null, undefined]) {
    const gh = mockGh((_args, input) => {
      expect(JSON.parse(required(input)).query).toContain("originalStartLine");
      return {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [
                  {
                    id: "t",
                    path: finding.file,
                    line: 3,
                    startLine: start,
                    comments: {
                      nodes: [
                        {
                          id: "c",
                          body: marker,
                          path: finding.file,
                          createdAt: "2026-01-01T00:00:00Z",
                          originalLine: 13,
                          originalStartLine: start,
                          author: { login: "bot", __typename: "Bot" },
                        },
                      ],
                    },
                  },
                ],
                pageInfo: {},
              },
            },
          },
        },
      };
    });
    const thread = (await gh.listThreads({ repo: "o/r", number: 1 })).threads[0] ?? missing();
    expect(thread.line).toBe(start ?? 3);
    if (start === undefined) expect(thread.comments[0]).not.toHaveProperty("original_start_line");
    else expect(required(thread.comments[0]).original_start_line).toBe(start);
  }
});
test("benchmark projects start/end and original start with legacy compatibility", () => {
  const thread: AllReviewThread = {
    id: "t",
    root: { id: "c", body: "Authored", author: "bot", author_type: "Bot" },
    file: finding.file,
    line: 3,
    side: "RIGHT",
    original_line: 13,
    original_commit: sha,
    resolved: false,
    outdated: false,
    minimized: false,
    fingerprint: fp,
  };
  const capture = (t: AllReviewThread) =>
    goldenFromThreads({
      complete: true,
      reasons: [],
      repo: "o/r",
      pr: 1,
      head_sha: sha,
      base_sha: sha,
      threads: [t],
    }).entries[0] ?? missing();
  expect(capture({ ...thread, start_line: 2, original_start_line: 12 })).toMatchObject({
    line: 2,
    end_line: 3,
    original_line: 12,
  });
  const entry = capture({ ...thread, start_line: null, original_start_line: null });
  expect(entry.line).toBe(3);
  expect(entry.original_line).toBe(13);
  expect(entry).not.toHaveProperty("end_line");
  expect(capture(thread)).not.toHaveProperty("end_line");
});
test("all-author GraphQL capture preserves start metadata without extra calls", async () => {
  let calls = 0;
  const gh = mockGh((_args, input) => {
    calls++;
    expect(JSON.parse(required(input)).query).toContain("startLine");
    expect(JSON.parse(required(input)).query).toContain("originalStartLine");
    return {
      data: {
        repository: {
          pullRequest: {
            headRefOid: sha,
            baseRefOid: sha,
            reviewThreads: {
              nodes: [
                {
                  id: "t",
                  path: finding.file,
                  line: 3,
                  startLine: 2,
                  originalLine: 13,
                  originalStartLine: 12,
                  diffSide: "RIGHT",
                  comments: { nodes: [{ id: "c", body: marker, originalCommit: { oid: sha } }] },
                },
              ],
              pageInfo: { hasNextPage: false },
            },
          },
        },
      },
    };
  });
  const result = await gh.listAllThreads({ repo: "o/r", number: 1 });
  expect(result.complete).toBe(true);
  expect(result.threads[0]).toMatchObject({
    line: 3,
    start_line: 2,
    original_line: 13,
    original_start_line: 12,
  });
  expect(calls).toBe(2); // Existing bounded end-of-capture head confirmation is unchanged.
});

function missing(): never {
  throw new Error("Missing test fixture value");
}
function required<T>(value: T | undefined): T {
  return value === undefined ? missing() : value;
}

test("legacy single-line paths remain accepted while native ranges use stricter paths", async () => {
  const paths = ["src\\legacy.ts", "src//legacy.ts", "./legacy.ts", "C:legacy.ts"];
  let submitted: { path: string; line: number; start_line?: number }[] = [];
  const gh = mockGh((args, input) => {
    if (args[1]?.endsWith("/reviews")) {
      submitted = JSON.parse(required(input)).comments;
      return { id: 7 };
    }
    if (args[1]?.includes("/reviews/7/comments")) return [[{ id: 8, body: marker }]];
    return args.includes("--method") ? { id: 9 } : [];
  });
  const comment = required(plan().comments[0]);
  const { end_line: _endLine, ...single } = comment;
  await gh.postReview(
    { repo: "o/r", number: 1 },
    {
      commitId: sha,
      event: "COMMENT",
      summaryMarkdown: "summary",
      comments: paths.flatMap((path) => [
        { ...single, path },
        { ...comment, path },
      ]),
    },
  );
  expect(submitted.map((comment) => comment.path)).toEqual(paths);
  expect(submitted.every((comment) => comment.line === 2 && comment.start_line === undefined)).toBe(true);
});
