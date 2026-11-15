import { expect, test } from "bun:test";
import { checkedGhResponses } from "./helpers/webhook-worker/gh-responses.ts";

const ref = { repo: "o/r", number: 1 };
const comment = {
  id: 999,
  body: "done",
  user: { login: "revu[bot]", type: "Bot" },
  author_association: "NONE",
  created_at: "2026-10-28T00:00:00Z",
  updated_at: "2026-10-28T00:00:00Z",
};

for (const method of ["post", "get", "list"] as const) {
  test(`comment fixtures use the real ${method} schema, including user.type`, async () => {
    const consume: Parameters<typeof checkedGhResponses>[1] = (gh) =>
      method === "post"
        ? gh.postIssueComment(ref, "done")
        : method === "get"
          ? gh.getIssueComment(ref, "999")
          : gh.listIssueComments(ref);
    const response = (value: unknown) => [method === "list" ? [value] : value];
    await checkedGhResponses(response(comment), consume);
    await expect(
      checkedGhResponses(response({ ...comment, user: { login: "revu[bot]" } }), consume),
    ).rejects.toThrow("type");
  });
}

test("reaction fixtures use the real listing and POST schemas", async () => {
  await checkedGhResponses([[{ id: 4, content: "eyes", user: { login: "revu[bot]" } }]], (gh) =>
    gh.listIssueCommentReactions(ref, "123", { content: "eyes" }),
  );
  await expect(
    checkedGhResponses([[{ id: 4, content: "eyes" }]], (gh) =>
      gh.listIssueCommentReactions(ref, "123", { content: "eyes" }),
    ),
  ).rejects.toThrow("user");
  await expect(
    checkedGhResponses([[{ id: 4, content: "+1", user: { login: "revu[bot]" } }]], (gh) =>
      gh.listIssueCommentReactions(ref, "123", { content: "eyes" }),
    ),
  ).rejects.toThrow("content");
  await expect(
    checkedGhResponses([{ id: {} }], (gh) => gh.addIssueCommentReaction(ref, "123", "eyes")),
  ).rejects.toThrow();
});
