import { expect, test } from "bun:test";
import { ALL_THREADS_QUERY } from "../src/vcs/gh.ts";

test("all-thread query selects fields from the bounded official schema fixture", async () => {
  const fixture = await Bun.file(`${import.meta.dir}/fixtures/github-review-thread-schema.json`).json();
  const metadata = fixture.metadata as Record<string, string>;
  const types = fixture.types as Record<string, string[]>;
  const threadFields = types.PullRequestReviewThread ?? [];
  const commentFields = types.PullRequestReviewComment ?? [];
  expect(metadata.source_url).toBe(
    "https://docs.github.com/en/graphql/reference/objects#pullrequestreviewthread",
  );
  expect(metadata.schema_url).toBe("https://docs.github.com/public/fpt/schema.docs.graphql");
  expect(metadata.retrieved_at).toBe("2026-09-10");
  expect(threadFields).not.toHaveLength(0);
  expect(commentFields).not.toHaveLength(0);
  for (const field of threadFields) expect(ALL_THREADS_QUERY).toContain(field);
  for (const field of commentFields) expect(ALL_THREADS_QUERY).toContain(field);
  expect(ALL_THREADS_QUERY).toMatch(
    /id isResolved isOutdated path line startLine diffSide originalLine originalStartLine/,
  );
  expect(ALL_THREADS_QUERY).toMatch(/comments\(first: 1\).*originalCommit \{ oid \}/s);
  expect(ALL_THREADS_QUERY).not.toMatch(/line side originalLine/);
});
