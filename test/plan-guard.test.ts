import { expect, test } from "bun:test";
import { optionalEquivalenceReservation, postReviewRunCount } from "../src/plan-guard.ts";
import type { DocumentationContributor } from "../src/stages/documentation.ts";

test("equivalence reservation includes all-cache and excludes disabled verification", () => {
  expect(postReviewRunCount({ verify: true, freshReviewRuns: 0, findings: 2, equivalenceRequests: 4 })).toBe(
    4,
  );
  expect(postReviewRunCount({ verify: false, freshReviewRuns: 2, findings: 2, equivalenceRequests: 4 })).toBe(
    0,
  );
  expect(postReviewRunCount({ verify: true, freshReviewRuns: 1, findings: 2, equivalenceRequests: 4 })).toBe(
    6,
  );
});

test("optional reservation uses only remaining capacity and never displaces required work", () => {
  expect(optionalEquivalenceReservation(true, 38, 40)).toBe(2);
  expect(optionalEquivalenceReservation(true, 41, 40)).toBe(0);
  expect(optionalEquivalenceReservation(true, 0, 40)).toBe(4);
  expect(optionalEquivalenceReservation(false, 0, 40)).toBe(0);
});

test("post-review guard reserves floor and uses exact contributors", () => {
  expect(postReviewRunCount({ verify: false, freshReviewRuns: 1, findings: 1 })).toBe(0);
  expect(postReviewRunCount({ verify: true, freshReviewRuns: 0, findings: 1 })).toBe(0);
  expect(postReviewRunCount({ verify: true, freshReviewRuns: 0, findings: 0, walkthrough: true })).toBe(1);
  expect(postReviewRunCount({ verify: true, freshReviewRuns: 1, findings: 0 })).toBe(2);
  expect(postReviewRunCount({ verify: true, freshReviewRuns: 1, findings: 6, contributors: [] })).toBe(2);
  const contributors = [
    {
      task_id: "task",
      raw_id: "finding",
      finding: {
        id: "finding",
        source: "correctness",
        kind: "bug",
        severity: "high",
        file: "a.ts",
        line: 1,
        title: "title",
        body: "body",
        confidence: 1,
        verdict: "n/a",
      },
    },
  ] as DocumentationContributor[];
  expect(postReviewRunCount({ verify: true, freshReviewRuns: 1, findings: 6, contributors })).toBe(3);
});
