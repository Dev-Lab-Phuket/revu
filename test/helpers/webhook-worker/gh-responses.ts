import { expect, spyOn } from "bun:test";
import { GhVcsProvider } from "../../../src/vcs/gh.ts";
import type { IssueComment } from "../../../src/vcs/provider.ts";

export function checkedBotReply(id: string, body: string, at = "2026-10-28T00:00:00Z") {
  return checkedIssueComment({
    id,
    body,
    author: { login: "revu[bot]", type: "Bot" },
    author_association: "NONE",
    created_at: at,
    updated_at: at,
  });
}

/** Provider-level fakes use author instead of the wire user field. */
export async function checkedIssueComment(comment: IssueComment): Promise<IssueComment> {
  const { author, ...fields } = comment;
  await checkedGhResponses([{ ...fields, user: author }], (gh) =>
    gh.postIssueComment({ repo: "o/r", number: 1 }, comment.body),
  );
  return comment;
}

/** Validate wire fixtures through the provider's real parsers, before lifecycle catches can hide errors. */
export async function checkedGhResponses(
  responses: unknown[],
  consume: (provider: GhVcsProvider) => Promise<unknown>,
): Promise<unknown[]> {
  const provider = new GhVcsProvider("offline-fixture-only");
  let index = 0;
  const transport = spyOn(
    provider as unknown as { gh: (...args: unknown[]) => Promise<string> },
    "gh",
  ).mockImplementation(async () => {
    if (index >= responses.length) throw new Error("unexpected fixture transport call");
    return JSON.stringify(responses[index++]);
  });
  try {
    await consume(provider);
    expect(index).toBe(responses.length);
    return responses;
  } finally {
    transport.mockRestore();
  }
}
