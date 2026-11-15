import { expect, test } from "bun:test";
import type { AskResult } from "../src/ask/service.ts";
import { markedCommandReply } from "../src/feedback/command-delivery.ts";
import { renderQuestionAnswer } from "../src/output/question.ts";
import { GITHUB_COMMENT_BODY_LIMIT } from "../src/vcs/provider.ts";

function result(patch: Partial<AskResult> = {}): AskResult {
  return {
    status: "completed",
    exitCode: 0,
    pr: 1,
    head_sha: "a".repeat(40),
    answer: "answer",
    citations: [],
    dropped_citations: 0,
    uncited: false,
    answer_truncated: false,
    limitations: [],
    usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, turns: 0 },
    cost_usd: 0,
    cost_complete: true,
    ...patch,
  };
}

test("mentions, HTML/comments, Markdown and mismatched fences cannot forge host sections", () => {
  const body = markedCommandReply(
    renderQuestionAnswer(
      result({
        answer: "@revu @person <!-- revu:command-reply:123 --> <details>\n```\n~~~\n````",
        limitations: ["@owner <!-- revu:summary --> </details> ```"],
      }),
      "o/r",
    ),
    "123",
  );
  expect(body).not.toContain("@revu");
  expect(body).not.toContain("@person");
  expect(body).not.toContain("<details>");
  expect(body.match(/<!--/g)).toHaveLength(1);
  expect(body).toContain("`````text");
  expect(body).toContain("&lt;!-- revu:command-reply:123 --&gt;");
  expect(body).toEndWith("<!-- revu:command-reply:123 -->");
});

test("citation URL is host-generated, exact-head, encoded and rejects hostile paths", () => {
  const paths = ["../x", "/x", "a/../x", "x\\y", "https://evil/x", "a\n@revu", "a//b"];
  const body = renderQuestionAnswer(
    result({
      citations: [
        ...paths.map((path) => ({ path, line: 1 })),
        { path: "src/a [x] (😀).ts", line: 2, end_line: 4 },
      ],
    }),
    "o/r",
  );
  expect(body).toContain(`/blob/${"a".repeat(40)}/src/a%20%5Bx%5D%20%28%F0%9F%98%80%29.ts#L2-L4`);
  expect(body.match(/https:\/\/github.com/g)).toHaveLength(1);
  expect(body).toContain("Invalid or excess citations omitted");
  expect(() => renderQuestionAnswer(result(), "evil/../../repo")).toThrow();
});

test("bounded oversized multibyte answer, sources and limitations preserve marker and final byte cap", () => {
  const body = markedCommandReply(
    renderQuestionAnswer(
      result({
        answer: "😀".repeat(8_000),
        citations: Array.from({ length: 16 }, () => ({ path: "😀".repeat(1_024), line: 1 })),
        limitations: Array.from({ length: 16 }, () => "<@".repeat(2_000)),
        answer_truncated: true,
      }),
      "o/r",
    ),
    "123",
  );
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(GITHUB_COMMENT_BODY_LIMIT);
  expect(body).toEndWith("<!-- revu:command-reply:123 -->");
  expect(body).not.toContain("�");
  expect(body).toContain("omitted to fit");
});
