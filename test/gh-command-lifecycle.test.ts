import { expect, test } from "bun:test";
import { GhVcsProvider } from "../src/vcs/gh.ts";

const ref = { repo: "O/R", number: 7 };
const comment = {
  id: 42,
  body: "reply",
  user: { login: "revu[bot]", type: "Bot" },
  author_association: "NONE",
  created_at: "2026-10-28T00:00:00Z",
  updated_at: "2026-10-28T00:00:00Z",
};
function fixture(responses: (unknown | Error)[]) {
  const calls: unknown[][] = [];
  const gh = new GhVcsProvider();
  // Stub only the process boundary: keep endpoint construction and schema parsing real.
  (gh as unknown as { gh: (...args: unknown[]) => Promise<string> }).gh = async (...args) => {
    calls.push(args);
    const value = responses.shift();
    if (value instanceof Error) throw value;
    return JSON.stringify(value);
  };
  return { gh, calls };
}

test("comment retrieval and reaction creation/deletion use exact repo-scoped API arguments", async () => {
  const { gh, calls } = fixture([comment, { id: 123 }, {}]);
  expect(await gh.getIssueComment(ref, "42")).toMatchObject({
    id: "42",
    author: { login: "revu[bot]", type: "Bot" },
  });
  expect(await gh.addIssueCommentReaction(ref, "42", "eyes")).toEqual({ id: "123" });
  expect(await gh.deleteIssueCommentReaction(ref, "42", "123")).toBe("deleted");
  expect(calls).toEqual([
    [["api", "--method", "GET", "repos/o/r/issues/comments/42"], true, undefined, undefined, "o/r"],
    [
      ["api", "repos/o/r/issues/comments/42/reactions", "--method", "POST", "--input", "-"],
      true,
      undefined,
      '{"content":"eyes"}',
      "o/r",
    ],
    [
      ["api", "repos/o/r/issues/comments/42/reactions/123", "--method", "DELETE"],
      true,
      undefined,
      undefined,
      "o/r",
    ],
  ]);
});

test("reaction listing paginates with content filter and stops at 100", async () => {
  const page = Array.from({ length: 10 }, (_, i) => ({
    id: i + 1,
    content: "eyes",
    user: { login: "revu[bot]" },
  }));
  const { gh, calls } = fixture(Array.from({ length: 11 }, () => page));
  const result = await gh.listIssueCommentReactions(ref, "42", { content: "eyes" });
  expect(result).toHaveLength(100);
  expect(result[0]).toEqual({ id: "1", user: { login: "revu[bot]" } });
  expect(calls).toHaveLength(10);
  for (let i = 0; i < 10; i++)
    expect(calls[i]).toEqual([
      [
        "api",
        "--method",
        "GET",
        "repos/o/r/issues/comments/42/reactions",
        "-f",
        "per_page=10",
        "-f",
        `page=${i + 1}`,
        "-f",
        "content=eyes",
      ],
      true,
      undefined,
      undefined,
      "o/r",
    ]);
  const short = fixture([
    page.map((r) => ({ ...r, content: "+1" })),
    [{ id: "11", content: "+1", user: { login: "other" } }],
  ]);
  const wrong = fixture([[{ id: "1", content: "eyes", user: { login: "revu[bot]" } }]]);
  await expect(wrong.gh.listIssueCommentReactions(ref, "42", { content: "+1" })).rejects.toThrow();
  expect(await short.gh.listIssueCommentReactions(ref, "42", { content: "+1" })).toHaveLength(11);
  expect(short.calls).toHaveLength(2);
  expect(short.calls[0]?.[0]).toContain("content=+1");
});

test("only HTTP 404 means missing, access and transport errors propagate", async () => {
  for (const message of [
    "gh: Not Found (HTTP 404)",
    "gh: Forbidden (HTTP 403)",
    "transport error",
    "404 is a comment id",
  ]) {
    const { gh } = fixture([new Error(message), new Error(message)]);
    if (message.includes("HTTP 404")) {
      expect(await gh.getIssueComment(ref, "42")).toBeNull();
      expect(await gh.deleteIssueCommentReaction(ref, "42", "99")).toBe("missing");
    } else {
      await expect(gh.getIssueComment(ref, "42")).rejects.toThrow(message);
      await expect(gh.deleteIssueCommentReaction(ref, "42", "99")).rejects.toThrow(message);
    }
  }
});

test("reply reconciliation listing retains bot metadata and timestamp arguments", async () => {
  const { gh, calls } = fixture([[[comment], [{ ...comment, id: 43 }]]]);
  expect(await gh.listIssueComments(ref, { since: comment.created_at })).toHaveLength(2);
  expect(calls[0]).toEqual([
    [
      "api",
      "--method",
      "GET",
      "repos/o/r/issues/7/comments",
      "--paginate",
      "--slurp",
      "-f",
      "per_page=100",
      "-f",
      `since=${comment.created_at}`,
    ],
    true,
    undefined,
    undefined,
    "o/r",
  ]);
});

test("reaction identity supports string IDs and legacy empty responses", async () => {
  const { gh } = fixture([{ id: "999" }, {}]);
  expect(await gh.addIssueCommentReaction(ref, "42", "eyes")).toEqual({ id: "999" });
  expect(await gh.addIssueCommentReaction(ref, "42", "eyes")).toBeUndefined();
});
